import { statSync } from 'fs';
import {
  apiStream,
  dirCreate,
  fileCreateFromStream,
  fileExists,
  fileReadYaml,
  fileValidateMetadata,
  Package,
  PackageVersion,
  packageErrors,
  pathGetSlug,
  pathGetVersion,
  PluginFile,
  PresetFile,
  RegistryType,
  ProjectFile,
} from '@open-audio-stack/core';
import path from 'path';
import { ZodIssue } from 'zod';
import { vtScanUrls } from './virustotal.js';
import { resolvePngImage } from './image.js';
import { formatIssues } from './validateFormat.js';

const filePath: string = process.argv[2];
// Split on either separator so a forward-slash path (the form used in AGENTS.md's own
// example command) still splits correctly when run on Windows, where path.sep is '\\'.
const subPath: string = filePath.split(/[\\/]/).slice(2).join(path.sep);
// const type: string = filePath.split(/[\\/]/).slice(1, 2).join(path.sep);
const slug: string = pathGetSlug(subPath, path.sep);
const version: string = pathGetVersion(subPath, path.sep);

// Validate metadata
const pkgJson = fileReadYaml(filePath) as PackageVersion;

// Images are served as .jpg. A committed .png is converted to .jpg locally and the yaml updated (#589).
const registryUrl = 'https://open-audio-stack.github.io/open-audio-stack-registry/';
const imageResult = pkgJson.image
  ? resolvePngImage(filePath, pkgJson.image.replace(registryUrl, 'src/'), Boolean(process.env.CI))
  : ({ status: 'none' } as const);
if (imageResult.status === 'converted') {
  pkgJson.image = pkgJson.image.replace(/\.png$/i, '.jpg');
  console.log(`Converted ${imageResult.pngPath} to ${imageResult.jpgPath} and set image to .jpg in ${filePath}`);
}

// Report schema errors one per line, instead of letting addVersion() throw a raw JSON dump.
// The path is src/<registry type>/<org>/<package>/<version>/index.yaml
const registryType = Object.values(RegistryType).find(type => filePath.split(/[\\/]/).includes(type));
const schemaErrors = packageErrors(pkgJson, registryType);
if (schemaErrors.length > 0) {
  console.error(formatIssues(`${slug}/${version}`, schemaErrors, pkgJson));
  console.error(`\n${schemaErrors.length} validation error(s). Fix these and run validate again.`);
  process.exit(1);
}
const pkg = new Package(slug);
pkg.addVersion(version, pkgJson);
pkg.logEnable();
pkg.outputReport();

let hasErrors = false;

if (imageResult.status === 'error') {
  hasErrors = true;
  pkg.logErrors([{ message: imageResult.message, path: ['image'] }] as ZodIssue[]);
}

// Loop through files in yaml file
for (const type in pkgJson.files) {
  const file: PluginFile | PresetFile | ProjectFile = pkgJson.files[type];
  // Sanitised: the basename comes from a PR-controlled url and ends up in paths and CI output.
  const fileName: string = path.basename(file.url).replace(/[^\w.-]/g, '_');
  // Prefix with the file's own index so two entries that happen to share a
  // basename (e.g. re-uploaded GitHub attachment URLs) never collide and
  // silently validate against the wrong downloaded bytes.
  const fileLocalPath: string = path.join('test', 'downloads', slug, version, `${type}-${fileName}`);

  // Reject mutable GitHub branch/tag archive URLs — they change sha256 on every commit
  const mutableArchivePattern = /github\.com\/[^/]+\/[^/]+\/archive\/refs\/(heads|tags)\//;
  if (mutableArchivePattern.test(file.url)) {
    hasErrors = true;
    const suggestedUrl = file.url.replace(/\/archive\/refs\/(heads|tags)\/[^/]+\.zip$/, '/archive/<commit-sha>.zip');
    pkg.logErrors([
      {
        message: `url points to a mutable branch archive, pin to a specific commit instead: ${suggestedUrl}`,
        path: ['url'],
      },
    ] as ZodIssue[]);
  }

  // Download file if it doesn't already exist
  // Downloads directory is scanned for viruses in the next GitHub Action
  if (!fileExists(fileLocalPath)) {
    try {
      const fileStream = await apiStream(file.url);
      dirCreate(path.dirname(fileLocalPath));
      await fileCreateFromStream(fileLocalPath, fileStream);
    } catch (err) {
      hasErrors = true;
      const message = err instanceof Error ? err.message : String(err);
      pkg.logErrors([{ message: `Failed to download file: ${message}`, path: ['url'] }] as ZodIssue[]);
      continue;
    }
  }

  // Validate file vs package metadata and output errors
  const errorsFile = await fileValidateMetadata(fileLocalPath, file);
  if (errorsFile.length > 0) hasErrors = true;
  pkg.logErrors(errorsFile);
}

// Ensure image and audio files exist locally in registry, and have content
const isMissingOrEmpty = (filePath: string) => !fileExists(filePath) || statSync(filePath).size === 0;
const audioPathLocal = pkgJson.audio?.replace('https://open-audio-stack.github.io/open-audio-stack-registry/', 'src/');
if (audioPathLocal && isMissingOrEmpty(audioPathLocal)) {
  hasErrors = true;
  pkg.logErrors([
    {
      message: 'File does not exist locally or is empty',
      path: [audioPathLocal],
    },
  ] as ZodIssue[]);
}
const imagePathLocal: string = pkgJson.image.replace(registryUrl, 'src/');
if (isMissingOrEmpty(imagePathLocal)) {
  hasErrors = true;
  pkg.logErrors([
    {
      message: 'File does not exist locally or is empty',
      path: [imagePathLocal],
    },
  ] as ZodIssue[]);
}

// Upload any release files VirusTotal has never seen, so their report links resolve. This never changes the
// exit code. Without a key CI does the same upload, but fork PRs have no key, so run this locally with
// VT_API_KEY set before opening the PR.
const apiKey = process.env.VT_API_KEY;
if (!apiKey) {
  console.log('VT_API_KEY is not set, skipping VirusTotal upload.');
} else {
  const files = Object.entries(pkgJson.files).map(([type, file]) => ({
    url: file.url,
    sha256: file.sha256,
    path: path.join('test', 'downloads', slug, version, `${type}-${path.basename(file.url).replace(/[^\w.-]/g, '_')}`),
  }));
  console.log(
    `Checking ${files.length} files on VirusTotal and uploading any it has not seen (paced to stay within the free API limit)...`,
  );
  const results = await vtScanUrls(
    files.map(f => (fileExists(f.path) ? f : { url: f.url, sha256: f.sha256 })),
    { apiKey, log: console.log },
  );
  for (const r of results) {
    console.log(`VirusTotal: ${r.url}\n  result: ${r.result || 'no result'}\n  ${r.link}`);
  }
}

if (hasErrors) process.exit(1);
