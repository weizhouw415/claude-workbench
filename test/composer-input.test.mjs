import test from 'node:test';
import assert from 'node:assert/strict';
import { createComposerInputGuard } from '../public/composer-input.js';

const enter = overrides => ({ key: 'Enter', keyCode: 13, isComposing: false, shiftKey: false, repeat: false, ...overrides });

test('plain English sends on Enter while Shift+Enter stays a native newline', () => {
  const guard = createComposerInputGuard();
  assert.equal(guard.keydown({ key: 'a', keyCode: 65 }), 'none');
  assert.equal(guard.keydown(enter({ shiftKey: true })), 'none');
  assert.equal(guard.keydown(enter({ defaultPrevented: true })), 'none');
  assert.equal(guard.keydown(enter()), 'send');
});

test('IME confirmation before compositionend does not send; the next press does', () => {
  const guard = createComposerInputGuard();
  guard.compositionStart();
  assert.equal(guard.keydown(enter({ isComposing: true })), 'composition');
  guard.compositionEnd();
  guard.keyup(enter());
  // No timeout or extra ignored keypress is required after confirming text.
  assert.equal(guard.keydown(enter()), 'send');
});

test('WebKit compositionend-before-keydown with isComposing=false does not send', () => {
  const guard = createComposerInputGuard();
  guard.compositionStart();
  guard.compositionEnd();
  assert.equal(guard.keydown(enter({ keyCode: 229, isComposing: false })), 'composition');
  assert.equal(guard.keydown(enter({ repeat: true })), 'suppress');
  guard.keyup(enter());
  assert.equal(guard.keydown(enter()), 'send');
});

test('composition state covers a missing isComposing signal', () => {
  const guard = createComposerInputGuard();
  guard.compositionStart();
  assert.equal(guard.keydown(enter()), 'composition');
  guard.compositionEnd();
  assert.equal(guard.keydown(enter()), 'suppress');
  guard.keyup(enter());
  assert.equal(guard.keydown(enter()), 'send');
});

test('Space or mouse candidate selection does not swallow the next Enter', () => {
  const guard = createComposerInputGuard();
  guard.compositionStart();
  assert.equal(guard.keydown({ key: ' ', keyCode: 229, isComposing: true }), 'composition');
  guard.compositionEnd();
  guard.keyup({ key: ' ', keyCode: 32 });
  assert.equal(guard.keydown(enter()), 'send');
  guard.reset();
  guard.compositionStart();
  guard.compositionEnd();
  assert.equal(guard.keydown(enter()), 'send');
});

test('held Enter and stale composition state cannot trigger an accidental send', () => {
  const guard = createComposerInputGuard();
  assert.equal(guard.keydown(enter({ repeat: true })), 'suppress');
  guard.compositionStart();
  guard.keydown(enter());
  guard.reset(); // Leaving the field/window clears stale held-key state.
  assert.equal(guard.keydown(enter()), 'send');
});
