import assert from 'node:assert/strict';
import test from 'node:test';
import {
  containsRedactedProxyCredentials,
  formatHostForUrl,
  normalizeManualProxyUrl,
  parseProxyEndpointUrl,
  proxyUrlHasCredentials,
  redactProxyUrl,
  safeDecodeComponent,
  splitProxyScheme,
  unbracketHost,
} from '../dist/proxy/url.js';

test('proxy/url: host formatting, decoding, and scheme splitting cover all branches', () => {
  assert.equal(unbracketHost('[::1]'), '::1');
  assert.equal(unbracketHost('127.0.0.1'), '127.0.0.1');

  assert.equal(formatHostForUrl(' ::1 '), '[::1]');
  assert.equal(formatHostForUrl('[::1]'), '[::1]');
  assert.equal(formatHostForUrl(' example.invalid '), 'example.invalid');

  assert.equal(safeDecodeComponent('a%20b'), 'a b');
  assert.equal(safeDecodeComponent('%E0%A4%A'), '%E0%A4%A');

  assert.deepEqual(splitProxyScheme('HTTPS://example.invalid:8443'), {
    hasScheme: true,
    rawScheme: 'HTTPS',
    schemePrefix: 'https://',
    rest: 'example.invalid:8443',
  });
  assert.deepEqual(splitProxyScheme('example.invalid:8080'), {
    hasScheme: false,
    rawScheme: '',
    schemePrefix: '',
    rest: 'example.invalid:8080',
  });
});

test('proxy/url: parseProxyEndpointUrl covers socks variants, default ports, credentials, and invalid inputs', () => {
  assert.equal(parseProxyEndpointUrl('http', undefined), null);
  assert.equal(parseProxyEndpointUrl('http', '   '), null);

  // SOCKS schemes (valid, missing port, invalid URL)
  assert.deepEqual(parseProxyEndpointUrl('http', 'socks5://127.0.0.1:1080'), {
    scheme: 'socks',
    url: 'socks5://127.0.0.1:1080',
  });
  assert.deepEqual(parseProxyEndpointUrl('http', 'socks5h://example.invalid:1081'), {
    scheme: 'socks',
    url: 'socks5h://example.invalid:1081',
  });
  assert.equal(parseProxyEndpointUrl('http', 'socks5://127.0.0.1'), null);
  assert.equal(parseProxyEndpointUrl('http', 'socks5://[invalid'), null);

  // HTTP / HTTPS with explicit & default ports + credentials
  assert.deepEqual(parseProxyEndpointUrl('http', 'http://example.invalid'), {
    scheme: 'http',
    url: 'http://example.invalid:80',
  });
  assert.deepEqual(parseProxyEndpointUrl('http', 'https://user:pass@example.invalid'), {
    scheme: 'https',
    url: 'https://user:pass@example.invalid:443',
  });
  assert.deepEqual(parseProxyEndpointUrl('http', 'http://onlyuser@example.invalid:3128'), {
    scheme: 'http',
    url: 'http://onlyuser@example.invalid:3128',
  });
  assert.deepEqual(parseProxyEndpointUrl('http', 'example.invalid:8080'), {
    scheme: 'http',
    url: 'http://example.invalid:8080',
  });

  // defaultScheme = 'socks5' with bare host:port (with & without port)
  assert.deepEqual(parseProxyEndpointUrl('socks5', 'example.invalid:1080'), {
    scheme: 'socks',
    url: 'socks5://example.invalid:1080',
  });
  assert.equal(parseProxyEndpointUrl('socks5', 'example.invalid'), null);

  // Invalid port / invalid URL
  assert.equal(parseProxyEndpointUrl('http', 'http://example.invalid:0'), null);
  assert.equal(parseProxyEndpointUrl('http', 'http://example.invalid:70000'), null);
  assert.equal(parseProxyEndpointUrl('http', 'http://[bad-ipv6'), null);
});

test('proxy/url: containsRedactedProxyCredentials, proxyUrlHasCredentials, and redactProxyUrl edge cases', () => {
  assert.equal(containsRedactedProxyCredentials(''), false);
  assert.equal(containsRedactedProxyCredentials('http://example.invalid:8080'), false);
  assert.equal(containsRedactedProxyCredentials('http://user:[REDACTED]@example.invalid:8080'), true);
  assert.equal(containsRedactedProxyCredentials('http://user:%5BREDACTED%5D@example.invalid:8080'), true);
  assert.equal(containsRedactedProxyCredentials('http://user:%5bRedacted%5d@example.invalid:8080'), true);
  assert.equal(containsRedactedProxyCredentials('http://user:realpass@example.invalid:8080'), false);

  assert.equal(proxyUrlHasCredentials(null), false);
  assert.equal(proxyUrlHasCredentials(undefined), false);
  assert.equal(proxyUrlHasCredentials('   '), false);
  assert.equal(proxyUrlHasCredentials('http://example.invalid:8080'), false);
  assert.equal(proxyUrlHasCredentials('http://@example.invalid:8080'), false);
  assert.equal(proxyUrlHasCredentials('http://alice:p/a?s#s@example.invalid:8080'), true);
  assert.equal(proxyUrlHasCredentials('http://alice:p/a?s@example.invalid/path'), true);

  assert.equal(redactProxyUrl(null), null);
  assert.equal(redactProxyUrl(''), '');
  assert.equal(redactProxyUrl('   '), '   ');
  assert.equal(redactProxyUrl('  http://example.invalid:8080  '), 'http://example.invalid:8080');
  assert.equal(redactProxyUrl('http://example.invalid:8080/path?x=1'), 'http://example.invalid:8080');
  assert.equal(redactProxyUrl('example.invalid:8080/path'), 'example.invalid:8080');
  assert.equal(redactProxyUrl('http://@example.invalid:8080'), 'http://@example.invalid:8080');
  assert.equal(redactProxyUrl('http://token@example.invalid:8080'), 'http://[REDACTED]@example.invalid:8080');
  assert.equal(redactProxyUrl('http://token:@example.invalid:8080'), 'http://[REDACTED]@example.invalid:8080');
  assert.equal(
    redactProxyUrl('http://alice:p/w?q#f@example.invalid:8080/secret'),
    'http://alice:[REDACTED]@example.invalid:8080',
  );
});

test('proxy/url: normalizeManualProxyUrl validates every rejection and normalization branch', () => {
  // Valid normalizations
  assert.equal(normalizeManualProxyUrl('example.invalid:8080'), 'http://example.invalid:8080');
  assert.equal(normalizeManualProxyUrl('https://[::1]:443'), 'https://[::1]:443');
  assert.equal(normalizeManualProxyUrl('http://alice@example.invalid:80'), 'http://alice@example.invalid:80');
  assert.equal(
    normalizeManualProxyUrl('http://alice:secret@example.invalid:3128'),
    'http://alice:secret@example.invalid:3128',
  );

  // Rejections covering every branch
  assert.throws(() => normalizeManualProxyUrl(123));
  assert.throws(() => normalizeManualProxyUrl('   '));
  assert.throws(() => normalizeManualProxyUrl('http://proxy\n.example.invalid:8080'));
  assert.throws(() => normalizeManualProxyUrl('http://example.invalid:8080\u0000'));
  assert.throws(() => normalizeManualProxyUrl('://example.invalid:8080'));
  assert.throws(() => normalizeManualProxyUrl('ftp://example.invalid:21'));
  assert.throws(() => normalizeManualProxyUrl('socks5://example.invalid:1080'));
  assert.throws(() => normalizeManualProxyUrl('javascript:alert(1)'));
  assert.throws(() => normalizeManualProxyUrl('http:8080'));
  assert.throws(() => normalizeManualProxyUrl('http://user:[REDACTED]@example.invalid:8080'));
  assert.throws(() => normalizeManualProxyUrl('http://user:%5BREDACTED%5D@example.invalid:8080'));
  assert.throws(() => normalizeManualProxyUrl('http://[broken'));
  assert.throws(() => normalizeManualProxyUrl('http://example.invalid:8080/subpath'));
  assert.throws(() => normalizeManualProxyUrl('http://example.invalid:8080?q=1'));
  assert.throws(() => normalizeManualProxyUrl('http://example.invalid:8080#frag'));
  assert.throws(() => normalizeManualProxyUrl('http://example.invalid'));
  assert.throws(() => normalizeManualProxyUrl('http://[::1]'));
  assert.throws(() => normalizeManualProxyUrl('http://example.invalid:0'));
  assert.throws(() => normalizeManualProxyUrl('http://example.invalid:65536'));
});
