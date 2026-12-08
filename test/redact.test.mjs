// Keys in the common formats are blanked in everything BrowserBear prints. All
// of these are made up, in each service's format.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startBear } from './harness.mjs';

const KEYS = {
  'Google OAuth client secret': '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5',
  'GitLab': 'glpat-' + 'Fak3GitLabT0kenAbc12',
  'Hugging Face': 'hf_FakeHuggingFaceTokenForBrowserBearAb',
  'npm': 'npm_Fak3NpmT0kenForBrowserBearTest0123456',
  'SendGrid': 'SG.Fak3SendGridIdAbcdef.Fak3SendGridSecretForBrowserBearTest0123456',
  'Slack app': 'xapp-1-A0FAKE123-1234567890-abcdef0123456789',
  'Groq': 'gsk_Fak3GroqKeyForBrowserBearTestAbcdefghijklmnopqrstuvw',
  'Replicate': 'r8_Fak3ReplicateTokenForBrowserBearTest0',
  'DigitalOcean': 'dop_v1_' + 'a1b2c3d4'.repeat(8),
  'Stripe webhook': 'whsec_Fak3StripeWebhookSecretForBrowserBear01',
  'Shopify': 'shpat_' + '0123456789abcdef'.repeat(2),
  'Linear': 'lin_api_Fak3LinearKeyForBrowserBearTestAbcdefghij',
  'Sentry': 'sntryu_' + 'fedcba98'.repeat(8),
  'PyPI': 'pypi-AgEIcHlwaS5vcmcFak3PyPITokenForBrowserBearTestAbcdefghijklmnop',
  'Fly.io deploy': 'FlyV1 fm2_lJPECAAAAAAAFak3FlyMacaroonForBrowserBear0123456789+/abcdefgh==,fm2_lJPEFak3SecondMacaroonForBrowserBearTest0123456789',
  'Fly.io personal': 'fo1_Fak3FlyPersonalTokenForBrowserBear01',
  'Convex deploy key': 'prod:happy-otter-123|eyJ2MiI6ImZha2VDb252ZXhEZXBsb3lLZXlGb3JCcm93c2VyQmVhciJ9',
};
const PEM = '-----BEGIN PRIVATE KEY-----\nMIIEvFak3PrivateKeyForBrowserBear\n-----END PRIVATE KEY-----';

// Snapshots clip long names with "…" before anything is blanked.
const CLIPPED = ['GOCSPX-Fak3Cl1pped…', 'prod:happy-otter-123|eyJ2MiI6…', 'whsec_ab+/Fak3…', '-----BEGIN RSA PRIVATE KEY----- MIIEpFak3…', 'hf_FakeClippedT…', 'FlyV1 fm2_lJPECAAAAAAAFak3Clipped…', 'fm2_lJPECAAAAAAAFak3FlyMacaroonForBrowserBear01,fm2_lJ…'];

test('keys in the common formats are blanked, and ordinary text is left alone', async (t) => {
  const plain = 'hf_ npm_ SG. glpat- fm2_ fo1_ FlyV1 alone, prod:server|ok 🐻';
  const titles = [...Object.values(KEYS), PEM, plain, ...CLIPPED];
  const { browserbear } = await startBear(t, ({ op }) => {
    if (op === 'tabs') return titles.map((title, i) => ({ tabId: i + 1, url: 'https://example.com/', title, active: false }));
    throw new Error(`no ${op} here`);
  });
  const out = await browserbear('tabs', '--profile', 'me@example.com');
  for (const [name, key] of Object.entries(KEYS)) assert.ok(!out.includes(key), `${name} key printed: ${out}`);
  assert.ok(!out.includes('Fak3PrivateKey') && out.includes('[a private key]'), `private key printed: ${out}`);
  assert.ok(out.includes(plain), `ordinary text changed: ${out}`);
  for (const clipped of CLIPPED) assert.ok(!out.includes(clipped.slice(0, -1)), `clipped key printed: ${clipped}`);
  assert.equal(out.split('[part of a key]').length - 1, CLIPPED.length, out);
});
