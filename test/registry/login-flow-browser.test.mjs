// Spec for the browser launcher behind the CLI's sign-in
// (src/registry/login-flow.ts `browserCommand`).
//
// On Windows the old launcher was `cmd /c start "" <url>`. `cmd.exe` treats
// `&` as a command separator, and an argument without spaces is passed to it
// unquoted, so an OAuth URL was cut at its first `&`. The launcher is now
// shell-free on every OS and the URL is always one intact argument.
//
// Run against the BUILT output: `yarn build && yarn node --test test/registry/login-flow-browser.test.mjs`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserCommand } from '../../dist/registry/login-flow.js';

test('browser: win32 uses rundll32 with the URL as one intact argument; darwin and linux unchanged', () => {
  const url = 'https://login.example.com/authorize?a=1&b=%20x^y&state=z=';
  const win = browserCommand('win32', url);
  assert.notEqual(win.command, 'cmd');
  assert.deepEqual(win, { command: 'rundll32', args: ['url.dll,FileProtocolHandler', url] });
  assert.deepEqual(browserCommand('darwin', url), { command: 'open', args: [url] });
  assert.deepEqual(browserCommand('linux', url), { command: 'xdg-open', args: [url] });
});
