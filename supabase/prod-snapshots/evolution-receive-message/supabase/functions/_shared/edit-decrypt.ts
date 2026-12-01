// ---------------------------------------------------------------------------
// Edicao de mensagem do WhatsApp (secretEncryptedMessage, secretEncType 2 = MESSAGE_EDIT).
//
// A Evolution entrega a edicao cifrada (encIv + encPayload). A chave sai do messageSecret da
// mensagem ORIGINAL, que ja esta no webhook_events dela (e as vezes vem repetido no evento da edicao):
//
//   chave = HKDF-SHA256(messageSecret, salt = 32 zeros,
//                       info = idDaOriginal + jidDeQuemEscreveu + jidDeQuemEditou + "Message Edit")
//   texto = AES-256-GCM(encPayload, chave, encIv)            (sem AAD; a tag sao os 16 bytes finais)
//
// Quem escreveu e quem editou sao a mesma pessoa, entao o JID entra duas vezes. Ele e o LID quando a
// conversa e enderecada por LID (addressingMode "lid"): em grupo vem em key.participant; em 1:1 a
// Evolution troca o LID pelo telefone, e por isso o chamador passa uma LISTA de candidatos.
//
// Candidato errado nunca vira texto errado: o AES-GCM autentica, so abre com a chave certa.
// Medido em 2026-12-01 nos 7 dias anteriores: 83 de 83 edicoes de grupo abriram.
//
// O que abre e um Message do protocolo: protocolMessage { key, type = 14, editedMessage { ... } }.
// Aqui so se le o que interessa pra mostrar: o texto novo (ou a legenda nova) e as mencoes.
// ---------------------------------------------------------------------------

const ROTULO = 'Message Edit';

// A Evolution serializa Buffer de varios jeitos: {"0":22,"1":50,...}, [22,50,...],
// {type:'Buffer',data:[...]} ou base64.
export function toBytes(x: unknown): Uint8Array | null {
  if (x == null) return null;
  if (x instanceof Uint8Array) return x;
  if (typeof x === 'string') {
    try {
      const bin = atob(x.replace(/-/g, '+').replace(/_/g, '/'));
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out.length ? out : null;
    } catch { return null; }
  }
  if (Array.isArray(x)) return x.length ? Uint8Array.from(x as number[]) : null;
  if (typeof x === 'object') {
    const o = x as Record<string, unknown>;
    if (o.type === 'Buffer' && Array.isArray(o.data)) return toBytes(o.data);
    const n = Object.keys(o).length;
    if (!n) return null;
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const v = o[String(i)];
      if (typeof v !== 'number') return null;
      out[i] = v;
    }
    return out;
  }
  return null;
}

// "5527...:12@s.whatsapp.net" -> "5527...@s.whatsapp.net" (o aparelho nao entra na chave)
export function bareJid(jid: unknown): string {
  if (typeof jid !== 'string' || !jid.includes('@')) return '';
  const [user, dom] = jid.trim().split('@');
  const u = user.split(':')[0];
  return u && dom ? `${u}@${dom}` : '';
}

// --- leitor minimo de protobuf (so varint e length-delimited interessam) ---
type Campo = { n: number; wire: number; num: number; bytes: Uint8Array | null };

function lerCampos(b: Uint8Array): Campo[] {
  const out: Campo[] = [];
  let i = 0;
  const varint = (): number => {
    let r = 0, mult = 1;
    for (let k = 0; k < 10; k++) {
      if (i >= b.length) throw new Error('varint truncado');
      const c = b[i++];
      r += (c & 0x7f) * mult; mult *= 128;
      if (!(c & 0x80)) return r;
    }
    throw new Error('varint longo demais');
  };
  while (i < b.length) {
    const tag = varint();
    const n = Math.floor(tag / 8), wire = tag & 7;
    if (wire === 0) out.push({ n, wire, num: varint(), bytes: null });
    else if (wire === 2) {
      const len = varint();
      if (i + len > b.length) throw new Error('campo truncado');
      out.push({ n, wire, num: 0, bytes: b.subarray(i, i + len) }); i += len;
    } else if (wire === 1) { i += 8; out.push({ n, wire, num: 0, bytes: null }); }
    else if (wire === 5) { i += 4; out.push({ n, wire, num: 0, bytes: null }); }
    else throw new Error(`wire type ${wire}`);
  }
  return out;
}

const utf8 = new TextDecoder('utf-8', { fatal: false });
function sub(campos: Campo[], n: number): Uint8Array | null { return campos.find((c) => c.n === n && c.wire === 2)?.bytes ?? null; }
function texto(campos: Campo[], n: number): string { const b = sub(campos, n); return b ? utf8.decode(b) : ''; }

export type EditedContent = {
  targetId: string;        // key.id da mensagem editada, lido de DENTRO do pacote cifrado
  text: string;            // texto novo, ou legenda nova quando a original e midia
  mentionedJid: string[];  // mencoes do texto novo
};

// Numeros de campo do WAProto: Message{conversation=1, imageMessage=3, extendedTextMessage=6,
// documentMessage=7, videoMessage=9, protocolMessage=12}; ProtocolMessage{key=1, type=2,
// editedMessage=14}; MessageKey{id=3}; ExtendedTextMessage{text=1, contextInfo=17};
// ImageMessage{caption=3}; VideoMessage{caption=7}; DocumentMessage{caption=20};
// ContextInfo{mentionedJid=15}.
export function parseEditedMessage(plain: Uint8Array): EditedContent | null {
  try {
    const proto = sub(lerCampos(plain), 12);
    if (!proto) return null;
    const p = lerCampos(proto);
    const tipo = p.find((c) => c.n === 2 && c.wire === 0)?.num;
    if (tipo !== 14) return null;
    const key = sub(p, 1);
    const targetId = key ? texto(lerCampos(key), 3) : '';
    const edited = sub(p, 14);
    if (!edited) return null;
    const m = lerCampos(edited);
    let text = texto(m, 1);
    let mentionedJid: string[] = [];
    const ext = sub(m, 6);
    if (ext) {
      const e = lerCampos(ext);
      text = text || texto(e, 1);
      const ctx = sub(e, 17);
      if (ctx) mentionedJid = lerCampos(ctx).filter((c) => c.n === 15 && c.bytes).map((c) => utf8.decode(c.bytes!));
    }
    for (const [campo, legenda] of [[3, 3], [9, 7], [7, 20]] as const) {
      if (text) break;
      const midia = sub(m, campo);
      if (midia) text = texto(lerCampos(midia), legenda);
    }
    return { targetId, text, mentionedJid };
  } catch { return null; }
}

async function chaveDaEdicao(secret: Uint8Array, targetId: string, jid: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const info = enc.encode(`${targetId}${jid}${jid}${ROTULO}`);
  const base = await crypto.subtle.importKey('raw', secret as unknown as BufferSource, 'HKDF', false, ['deriveKey']);
  return await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info },
    base, { name: 'AES-GCM', length: 256 }, false, ['decrypt'],
  );
}

export type DecryptResult =
  | { ok: true; content: EditedContent; jid: string }
  | { ok: false; reason: 'sem_segredo' | 'sem_payload' | 'sem_candidato' | 'nenhum_abriu' | 'formato' };

// secretEnc = message.secretEncryptedMessage; secret = messageSecret da ORIGINAL (ou o do proprio
// evento da edicao, quando vem); candidates = JIDs possiveis de quem editou, em ordem de preferencia.
export async function decryptEditedMessage(secretEnc: any, secret: unknown, candidates: Array<string | null | undefined>): Promise<DecryptResult> {
  const iv = toBytes(secretEnc?.encIv);
  const payload = toBytes(secretEnc?.encPayload);
  const targetId = typeof secretEnc?.targetMessageKey?.id === 'string' ? secretEnc.targetMessageKey.id : '';
  if (!iv || !payload || payload.length <= 16 || !targetId) return { ok: false, reason: 'sem_payload' };
  const seg = toBytes(secret);
  if (!seg || seg.length !== 32) return { ok: false, reason: 'sem_segredo' };
  const jids = [...new Set(candidates.map(bareJid).filter((j) => j && !j.endsWith('@g.us')))];
  if (!jids.length) return { ok: false, reason: 'sem_candidato' };
  for (const jid of jids) {
    let plain: ArrayBuffer;
    try {
      plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as unknown as BufferSource }, await chaveDaEdicao(seg, targetId, jid), payload as unknown as BufferSource);
    } catch { continue; } // chave errada: tenta o proximo candidato
    const content = parseEditedMessage(new Uint8Array(plain));
    return content ? { ok: true, content, jid } : { ok: false, reason: 'formato' };
  }
  return { ok: false, reason: 'nenhum_abriu' };
}
