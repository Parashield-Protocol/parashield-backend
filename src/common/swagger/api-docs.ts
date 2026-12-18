import { readFileSync } from 'fs';
import { join } from 'path';
import { REALTIME_DOCS } from './realtime-docs';

// #1069 — the bulk of the Swagger description used to be a large inline
// string literal in this file. It now lives in docs/openapi-description.md
// and is read once at bootstrap so this file stays small and the prose is
// easy to edit/review as plain markdown.
// Resolved from the process working directory (the app always runs from the
// repo/image root — see entrypoint.sh) rather than __dirname, since __dirname
// moves depending on where the TypeScript build places this file under dist/.
const OPENAPI_DESCRIPTION = readFileSync(
  join(process.cwd(), 'docs', 'openapi-description.md'),
  'utf8',
);

export const API_DOCS = OPENAPI_DESCRIPTION + REALTIME_DOCS;
