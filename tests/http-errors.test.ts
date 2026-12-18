import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DispatchConflictError,
  DispatchSessionNotFoundError,
  DispatchValidationError,
} from '../src/live-hive/dispatch-service.js';
import { toHttpError } from '../src/control/http-errors.js';
import { ForagerExecutionError } from '../src/session/forager.js';
import { BindingValidationError } from '../src/session/instantiate-foragers.js';
import { SessionBusyError } from '../src/session/session-errors.js';
import type { ExecutionCancelReason } from '../src/session/workspace.js';

interface Scenario {
  readonly label: string;
  readonly state: 'failed' | 'cancelled' | 'unknown';
  readonly cancelReason?: ExecutionCancelReason;
  readonly status: number;
  readonly code: string;
}

/**
 * Only a Workspace-attributed approval timer is `approval-timeout`; every
 * other cancelled execution stays `execution-cancelled`, and failed/unknown
 * executions remain internal 500.
 */
const SCENARIOS: readonly Scenario[] = [
  { label: 'failed', state: 'failed', status: 500, code: 'internal' },
  { label: 'unknown', state: 'unknown', status: 500, code: 'internal' },
  {
    label: 'cancelled without provenance',
    state: 'cancelled',
    status: 409,
    code: 'execution-cancelled',
  },
  {
    label: 'approval timeout',
    state: 'cancelled',
    cancelReason: 'approval-timeout',
    status: 409,
    code: 'approval-timeout',
  },
  {
    label: 'explicit cancel',
    state: 'cancelled',
    cancelReason: 'explicit-cancel',
    status: 409,
    code: 'execution-cancelled',
  },
  {
    label: 'replace cancel',
    state: 'cancelled',
    cancelReason: 'replace',
    status: 409,
    code: 'execution-cancelled',
  },
  {
    label: 'close cancel',
    state: 'cancelled',
    cancelReason: 'close',
    status: 409,
    code: 'execution-cancelled',
  },
];

for (const scenario of SCENARIOS) {
  test(`maps ${scenario.label} to ${String(scenario.status)} ${scenario.code}`, () => {
    const error = new ForagerExecutionError('node', scenario.state, 'native-detail', {
      ...(scenario.cancelReason === undefined
        ? {}
        : { cancelReason: scenario.cancelReason }),
    });

    const http = toHttpError(error);
    assert.equal(http.status, scenario.status);
    assert.equal(http.code, scenario.code);
    assert.equal(http.message.includes('native-detail'), false);
  });
}

test('an internal TypeError stays 500 internal instead of becoming a 400', () => {
  const http = toHttpError(new TypeError('boom'));
  assert.equal(http.status, 500);
  assert.equal(http.code, 'internal');
  assert.equal(http.message.includes('boom'), false);
});

test('a submission-time SessionBusyError maps to 409 session-busy', () => {
  const http = toHttpError(new SessionBusyError('session-1'));
  assert.equal(http.status, 409);
  assert.equal(http.code, 'session-busy');
  assert.equal(http.message, 'session is busy');
});

test('DispatchValidationError maps to 400 bad-request with its safe business message', () => {
  const http = toHttpError(
    new DispatchValidationError("forager 'bee' has no session binding"),
  );
  assert.equal(http.status, 400);
  assert.equal(http.code, 'bad-request');
  assert.equal(http.message, "forager 'bee' has no session binding");
});

test('BindingValidationError surfaces its first safe issue message as 400 bad-request', () => {
  const http = toHttpError(
    new BindingValidationError([
      {
        code: 'unknown-harness',
        nodeId: 'bee',
        message: "forager 'bee' fresh binding needs an explicit harness",
      },
    ]),
  );
  assert.equal(http.status, 400);
  assert.equal(http.code, 'bad-request');
  assert.equal(http.message, "forager 'bee' fresh binding needs an explicit harness");
});

test('dispatch not-found and conflict mapping stay 404 and 409', () => {
  const notFound = toHttpError(new DispatchSessionNotFoundError('missing-session'));
  assert.equal(notFound.status, 404);
  assert.equal(notFound.code, 'not-found');
  const conflict = toHttpError(new DispatchConflictError('sessionParams.model conflicts'));
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, 'conflict');
});
