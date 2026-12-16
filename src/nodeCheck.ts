/**
 * Runs before anything else: Dev Inbox needs Node 22 or newer (node:sqlite, fetch, AbortSignal.timeout).
 * On an older Node the error would otherwise be an unreadable import failure.
 */
const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  process.stderr.write(
    `dev-inbox needs Node 22 or newer. This is Node ${process.versions.node} (${process.execPath}).\n` +
      'Install Node 22 (e.g. brew install node@22, or nvm install 22), then run it again.\n' +
      'ViperTerm: Settings → Dev Inbox → custom command, e.g. /opt/homebrew/opt/node@22/bin/node ~/dev-inbox/dist/cli.js\n',
  );
  process.exit(3);
}
export {};
