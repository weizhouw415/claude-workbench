export function createComposerInputGuard() {
  let composing = false;
  let confirmationEnterHeld = false;

  return {
    compositionStart() { composing = true; },
    compositionEnd() { composing = false; },
    reset() { composing = false; confirmationEnterHeld = false; },
    keyup(event) { if (event.key === 'Enter' || event.keyCode === 13) confirmationEnterHeld = false; },
    keydown(event) {
      // WebKit may end composition before the confirming Enter, with
      // isComposing=false. IME-processed keydowns still carry keyCode 229.
      if (composing || event.isComposing || event.keyCode === 229) {
        if (event.key === 'Enter') confirmationEnterHeld = true;
        return 'composition';
      }
      if (event.key !== 'Enter' || event.shiftKey || event.defaultPrevented) return 'none';
      if (confirmationEnterHeld || event.repeat) return 'suppress';
      return 'send';
    }
  };
}
