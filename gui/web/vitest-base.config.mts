// Extra settings of the unit tests (`npm test`, picked up by `runnerConfig: true` in angular.json). The tests run in a
// real browser, which cannot read files, so repository JSON schemas come through commands that run on Node.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const schemaFile = fileURLToPath(new URL('../protocol/dashboard.schema.json', import.meta.url));
const repoSchemaDir = fileURLToPath(new URL('../../schema', import.meta.url));

export default {
  test: {
    browser: {
      commands: {
        readDashboardSchema: () => readFileSync(schemaFile, 'utf8'),
        readRepoSchemas: () => ({
          simulation: readFileSync(`${repoSchemaDir}/simulation.schema.json`, 'utf8'),
          runRequest: readFileSync(`${repoSchemaDir}/run-request.schema.json`, 'utf8'),
          sharedConstants: readFileSync(`${repoSchemaDir}/shared-constants.json`, 'utf8'),
        }),
      },
    },
  },
};
