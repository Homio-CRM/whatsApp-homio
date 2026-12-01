const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const scriptPath = path.join(root, 'supabase', 'functions', 'whatsapp-custom-js', 'script.js');
const ingestPath = path.join(root, 'supabase', 'functions', 'client-usage-ingest', 'index.ts');
const migrationPath = path.join(root, 'supabase', 'migrations', '20261023203000_client_usage_telemetry.sql');

const script = fs.readFileSync(scriptPath, 'utf8');
const ingest = fs.readFileSync(ingestPath, 'utf8');
const migration = fs.readFileSync(migrationPath, 'utf8');

// Compila todo o Custom JS sem executar o DOM.
new vm.Script(script.replace('export function homioCustomJs', 'function homioCustomJs'), {
  filename: 'whatsapp-custom-js/script.js',
});

const telemetry = script.split('11. TELEMETRIA DE USO OBSERVADO')[1].split('8. FAVICON')[0];
assert.ok(telemetry.includes('d8voPwkhJK7k7S5xjHcA'), 'piloto precisa ser Internal Testing');
assert.ok(telemetry.includes('PILOTOS[locationId]'), 'gate cliente precisa vir antes do fetch');
assert.ok(telemetry.includes('navigator.sendBeacon'), 'fechamento precisa usar sendBeacon');
assert.ok(telemetry.includes("module: moduloAtual()"), 'rota deve virar modulo normalizado');
assert.ok(telemetry.includes('var alvo = estado'), 'envio precisa preservar a fila da subconta original');
assert.ok(!telemetry.includes('new MutationObserver'), 'telemetria nao pode observar DOM');
assert.ok(!telemetry.includes('innerHTML'), 'telemetria nao le conteudo da tela');
assert.ok(!telemetry.includes('email'), 'telemetria nao envia email');

// Executa somente o bloco novo em uma conta fora do piloto. Isso prova que a
// trava acontece antes de qualquer request ou timer, sem depender do DOM da GHL.
const telemetryIife = telemetry.slice(
  telemetry.indexOf('(function () {'),
  telemetry.lastIndexOf('})();') + 5,
);
let fetches = 0;
let intervals = 0;
const fakeWindow = {
  Homio: {
    locationId: () => 'locationForaDoPiloto1',
    aoNavegar: (callback) => callback(),
  },
  addEventListener: () => {},
  crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000001' },
};
vm.runInNewContext(telemetryIife, {
  window: fakeWindow,
  document: { hidden: false, hasFocus: () => true, addEventListener: () => {} },
  location: { pathname: '/v2/location/locationForaDoPiloto1/dashboard' },
  navigator: {},
  sessionStorage: { getItem: () => null, setItem: () => {} },
  fetch: () => { fetches += 1; throw new Error('fetch inesperado'); },
  setInterval: () => { intervals += 1; return 1; },
  setTimeout: () => 1,
  Date,
  Math,
  Promise,
  JSON,
  String,
  Number,
  Array,
  Object,
  encodeURIComponent,
});
assert.equal(fetches, 0, 'conta fora do piloto nao pode gerar request');
assert.equal(intervals, 0, 'conta fora do piloto nao pode iniciar timer');
assert.equal(fakeWindow.Homio.telemetria.status().status, 'fora_do_piloto');

for (const required of [
  'client_usage_locations',
  'client_usage_users',
  'client_usage_events',
  'MAX_BODY_BYTES',
  'origin_not_allowed',
  'ignoreDuplicates: true',
]) assert.ok(ingest.includes(required), `EF sem contrato: ${required}`);

for (const required of [
  'enable row level security',
  'revoke all on table public.client_usage_events from anon, authenticated',
  'client_usage_daily_user_module',
  'client_usage_daily_location',
]) assert.ok(migration.includes(required), `migration sem protecao: ${required}`);

async function testPilotLifecycle() {
  const listeners = {};
  let requests = 0;
  let intervalsStarted = 0;
  let beacons = 0;
  const pilotWindow = {
    Homio: {
      locationId: () => 'd8voPwkhJK7k7S5xjHcA',
      aoNavegar: (callback) => callback(),
    },
    AppUtils: {
      Utilities: {
        getCurrentUser: () => ({ id: 'usuarioTeste01', name: 'Usuario Teste', role: 'user', type: 'account' }),
      },
    },
    addEventListener: (name, callback) => { listeners[name] = callback; },
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000001' },
  };
  const pilotDocument = {
    hidden: false,
    hasFocus: () => true,
    addEventListener: (name, callback) => { listeners[name] = callback; },
  };
  vm.runInNewContext(telemetryIife, {
    window: pilotWindow,
    document: pilotDocument,
    location: { pathname: '/v2/location/d8voPwkhJK7k7S5xjHcA/dashboard' },
    navigator: { sendBeacon: () => { beacons += 1; return true; } },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    fetch: () => {
      requests += 1;
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ enabled: true, batchSeconds: 300, idleSeconds: 120, maxBatchEvents: 25 }),
      });
    },
    setInterval: () => { intervalsStarted += 1; return 1; },
    setTimeout: () => 1,
    Date,
    Math,
    Promise,
    JSON,
    String,
    Number,
    Array,
    Object,
    Blob,
    encodeURIComponent,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 1, 'piloto deve consultar configuracao uma vez');
  assert.equal(intervalsStarted, 1, 'piloto habilitado deve iniciar agregacao');
  assert.equal(pilotWindow.Homio.telemetria.status().status, 'ativa');
  listeners.pagehide();
  assert.equal(beacons, 1, 'fechamento da pagina deve tentar um beacon agregado');
}

testPilotLifecycle()
  .then(() => console.log('client-usage static and lifecycle checks: OK'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
