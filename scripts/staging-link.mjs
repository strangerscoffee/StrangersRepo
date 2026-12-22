// Makes a new private link for staging (docs/staging.md) and saves it in a file outside the repository. Only its key's
// SHA-256 is kept here, in staging-link.json. Commit that and update staging: the old link then stops working.
//
//   npm run staging:link -- /somewhere/private/staging-link.txt
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOMAIN } from './deploy-staging.mjs';

function stop(message) { console.error(message + ' No link was made.'); process.exit(1); }

const [given, ...more] = process.argv.slice(2);
if (!given || given.startsWith('-') || more.length) stop('Give one path for the link: npm run staging:link -- /somewhere/private/staging-link.txt');

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
let folder;
try { folder = realpathSync(dirname(resolve(given))); } catch { stop('That folder doesn\'t exist.'); }
const inside = relative(root, folder);
// Nor in another copy of it: .git is a folder in a clone and a file in a second worktree.
const cloned = path => existsSync(join(path, '.git')) || (dirname(path) !== path && cloned(dirname(path)));
if ((inside !== '..' && !inside.startsWith('..' + sep)) || cloned(folder)) stop('Choose a folder outside the repository and any copy of it, so the link can\'t be committed.');

const file = join(folder, basename(given)), key = randomBytes(24).toString('base64url');
try { writeFileSync(file, `https://${DOMAIN}/staging/open#${key}\n`, { flag: 'wx', mode: 0o600 }); }
catch (error) { stop(error.code === 'EEXIST' ? 'There is already a file there.' : `The file couldn't be saved (${error.code}).`); }
try { writeFileSync(join(root, 'staging-link.json'), JSON.stringify({ sha256: createHash('sha256').update(key).digest('hex') }, null, 1).replace(/\n\s*/g, ' ') + '\n'); }
catch (error) { rmSync(file); stop(`staging-link.json couldn't be saved (${error.code}).`); }
console.log(`The new link is in ${file}. Give it to the owner, then commit staging-link.json and update staging. The old link then stops working.`);
