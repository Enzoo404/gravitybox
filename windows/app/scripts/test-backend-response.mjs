import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendRequestError, isBackendRequestError, unwrapBackendResponse } from '../src/lib/backend-response.ts';

test('unwrapBackendResponse returns payload when ok is true', () => {
  const reply = { ok: true, accounts: [{ id: 'a1' }] };
  assert.deepEqual(unwrapBackendResponse(reply), reply);
});

test('unwrapBackendResponse preserves rate_limited errorCode and retryAt on BackendRequestError', () => {
  const retryAt = 1_735_100_000_000;
  assert.throws(
    () =>
      unwrapBackendResponse({
        ok: false,
        error: 'GitHub API rate limit exceeded',
        errorCode: 'rate_limited',
        retryAt,
      }),
    (err) => {
      assert.ok(isBackendRequestError(err));
      assert.ok(err instanceof BackendRequestError);
      assert.equal(err.message, 'GitHub API rate limit exceeded');
      assert.equal(err.errorCode, 'rate_limited');
      assert.equal(err.retryAt, retryAt);
      assert.equal(err.payload?.retryAt, retryAt);
      return true;
    },
  );
});

test('unwrapBackendResponse preserves access_denied and snapshot_expired errorCodes', () => {
  for (const errorCode of ['access_denied', 'snapshot_expired']) {
    assert.throws(
      () =>
        unwrapBackendResponse({
          ok: false,
          message: `failed: ${errorCode}`,
          errorCode,
        }),
      (err) => {
        assert.ok(isBackendRequestError(err));
        assert.equal(err.errorCode, errorCode);
        assert.equal(err.message, `failed: ${errorCode}`);
        return true;
      },
    );
  }
});

test('unwrapBackendResponse preserves partial and failures fields for quota_refresh_all', () => {
  const failures = [{ id: 'acc-1', error: 'timeout' }];
  assert.throws(
    () =>
      unwrapBackendResponse({
        ok: false,
        partial: true,
        failures,
        accounts: [{ id: 'acc-2' }],
      }),
    (err) => {
      assert.ok(isBackendRequestError(err));
      assert.equal(err.message, 'Backend request failed');
      assert.equal(err.partial, true);
      assert.deepEqual(err.failures, failures);
      assert.equal(err.payload?.partial, true);
      assert.deepEqual(err.payload?.failures, failures);
      return true;
    },
  );
});

test('unwrapBackendResponse rejects null, primitive, and array responses', () => {
  for (const bad of [null, undefined, 'oops', 42, []]) {
    assert.throws(
      () => unwrapBackendResponse(bad),
      (err) => isBackendRequestError(err) && err.message === 'Invalid backend response',
    );
  }
});
