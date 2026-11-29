// Cross-layer protocol contract test of gui/client against OpenAPI 3.1 and WebSocket JSON Schemas generated into
// build/gui-protocol/ (or VEHICLE_SIL_PROTOCOL_DIR) by `python -m vehicle_sil_gui.openapi --write`.
// Kept out of standalone `npm run test:client` so Python-less web jobs do not depend on Python schema export.
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../web', import.meta.url));
const client = import.meta.dirname;

export default {
  test: {
    name: 'protocol-contract',
    root: web,
    dir: client,
    include: ['src/protocol-contract.spec.ts'],
    environment: 'node',
    globals: true,
  },
};
