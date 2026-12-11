// a.test.mjs imports lib-a. Its deps are exactly lib-a and itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { double } from './lib-a.mjs';

test('double', () => assert.equal(double(2), 4));
