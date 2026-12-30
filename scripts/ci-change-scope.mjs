// Decides which slow ci.yml jobs a pull request can skip. Writes two step
// outputs, both false on anything that is not a pull request:
//   docs_only   every changed file is Markdown: skip e2e and macos-packaged
//   skip_macos  every changed file is Markdown or under site/ or worker/,
//               none of which ships in the .app: skip macos-packaged
// A git failure exits non-zero, and the jobs then run (see ci.yml).
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const isMarkdown = (file) => file.endsWith('.md');
const isOutsideMacApp = (file) => isMarkdown(file) || file.startsWith('site/') || file.startsWith('worker/');

export function changeScope(files) {
  const some = files.length > 0;
  return { docsOnly: some && files.every(isMarkdown), skipMacos: some && files.every(isOutsideMacApp) };
}

function changedFiles(baseSha) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
  const mergeBase = git('merge-base', baseSha, 'HEAD').trim();
  // --no-renames lists both the old and new path of a rename, so moving app
  // code into worker/ (or renaming it to .md) still counts as an app change.
  return git('diff', '--no-renames', '--name-only', '-z', mergeBase, 'HEAD').split('\0').filter(Boolean);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.env.EVENT_NAME === 'pull_request' ? changedFiles(process.env.BASE_SHA) : [];
  console.log(`Changed files (${files.length}):\n${files.map((file) => `  ${file}`).join('\n')}`);
  const { docsOnly, skipMacos } = changeScope(files);
  const outputs = `docs_only=${docsOnly}\nskip_macos=${skipMacos}\n`;
  console.log(outputs);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, outputs);
}
