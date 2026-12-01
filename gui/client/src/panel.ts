import type { GuiClient } from './client';
import type { Front } from './front-types';
import type { VariableRef } from './variables';

/** Properties assigned by `PanelHost` to a custom dashboard panel element before insertion into the DOM. */
export interface DashboardPanelProps<
  Options extends Record<string, unknown> = Record<string, unknown>,
> {
  client: GuiClient;
  front: Front;
  options: Options;
  variables: VariableRef[];
}
