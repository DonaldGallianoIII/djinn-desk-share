// b.test.mjs imports lib-b. Its deps are exactly lib-b and itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { shout } from './lib-b.mjs';

test('shout', () => assert.equal(shout('ok'), 'OK'));
