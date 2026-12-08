/**
 * Dashboard file shapes and readers (`GET api/dashboard`).
 */

import {
  ProtocolError,
  Reader,
  array,
  boolean,
  field,
  integer,
  nullable,
  object,
  string,
} from './read';

/** Column span of a dashboard section, variable item, or custom panel item. */
export type DashboardSpan = 'normal' | 'wide' | 'full';

/**
 * One error in a dashboard file: line and column (from 1), location in the data (`sections[0].items[2].widget`), and
 * English text that says how to fix it.
 */
export interface DashboardFileError {
  line: number;
  column: number;
  at: string;
  message: string;
}

/** A variable written in the file (`<participant>.<variable name>` split up). */
export interface DashboardVariable {
  peer: string;
  name: string;
}

/**
 * An item in the file, of exactly one of these shapes (the parser drops items of an unknown shape).
 * - variable: shows a variable with a widget (the default widget if widget is null).
 * - panel: a custom panel (the name of a custom element).
 * - auto: the variables of that participant not placed elsewhere in the file (with the default widgets).
 */
export type DashboardFileItem =
  | {
      variable: DashboardVariable;
      widget: string | null;
      label: string | null;
      span?: DashboardSpan;
      options: Record<string, unknown>;
    }
  | {
      panel: string;
      label: string | null;
      span?: DashboardSpan;
      options: Record<string, unknown>;
      variables: DashboardVariable[];
    }
  | { auto: string };

/** A section of the file. */
export interface DashboardFileSection {
  title: string;
  collapsed: boolean;
  span?: DashboardSpan;
  items: DashboardFileItem[];
}

/** A custom panel module: the name written in the file, and the URL to load (relative to the screen's base). */
export interface DashboardPanelModule {
  module: string;
  url: string;
}

/** Contents of a dashboard file, as checked by the server. */
export interface DashboardFile {
  title: string | null;
  panels: DashboardPanelModule[];
  sections: DashboardFileSection[];
}

/**
 * `GET api/dashboard?file=<configuration file>`: `<name>.dashboard.yaml` next to the configuration file. When there is
 * none (found is false) or it has errors (errors; dashboard is null), the screen uses the automatic dashboard.
 */
export interface DashboardResponse {
  /** The configuration file (relative to root). */
  file: string;
  /** The dashboard file (relative to root). */
  path: string;
  found: boolean;
  errors: DashboardFileError[];
  dashboard: DashboardFile | null;
}

const readDashboardVariable: Reader<DashboardVariable> = (value, path) => {
  const f = object(value, path);
  return { peer: field(f, path, 'peer', string), name: field(f, path, 'name', string) };
};

const readOptions: Reader<Record<string, unknown>> = (value, path) => ({ ...object(value, path) });

const readDashboardSpan: Reader<DashboardSpan> = (value, path) => {
  if (value === 'normal' || value === 'wide' || value === 'full') return value;
  throw new ProtocolError(path, '"normal", "wide", or "full"');
};

const readDashboardItem = (value: unknown, path: string): DashboardFileItem | null => {
  const f = object(value, path);
  const label = (): string | null => field(f, path, 'label', nullable(string));
  const spanPart =
    f['span'] !== undefined ? { span: field(f, path, 'span', readDashboardSpan) } : {};
  if (f['variable'] !== undefined) {
    return {
      variable: field(f, path, 'variable', readDashboardVariable),
      widget: field(f, path, 'widget', nullable(string)),
      label: label(),
      ...spanPart,
      options: field(f, path, 'options', readOptions),
    };
  }
  if (f['panel'] !== undefined) {
    return {
      panel: field(f, path, 'panel', string),
      label: label(),
      ...spanPart,
      options: field(f, path, 'options', readOptions),
      variables: field(f, path, 'variables', array(readDashboardVariable)),
    };
  }
  if (f['auto'] !== undefined) return { auto: field(f, path, 'auto', string) };
  return null; // An item of an unknown shape
};

const readDashboardFile: Reader<DashboardFile> = (value, path) => {
  const f = object(value, path);
  return {
    title: field(f, path, 'title', nullable(string)),
    panels: field(
      f,
      path,
      'panels',
      array((item, p) => {
        const m = object(item, p);
        return { module: field(m, p, 'module', string), url: field(m, p, 'url', string) };
      }),
    ),
    sections: field(
      f,
      path,
      'sections',
      array((item, p) => {
        const s = object(item, p);
        return {
          title: field(s, p, 'title', string),
          collapsed: field(s, p, 'collapsed', boolean),
          ...(s['span'] !== undefined ? { span: field(s, p, 'span', readDashboardSpan) } : {}),
          items: field(s, p, 'items', array(readDashboardItem)).filter(
            (entry): entry is DashboardFileItem => entry !== null,
          ),
        };
      }),
    ),
  };
};

export const readDashboardResponse = (value: unknown): DashboardResponse => {
  const path = 'response';
  const f = object(value, path);
  return {
    file: field(f, path, 'file', string),
    path: field(f, path, 'path', string),
    found: field(f, path, 'found', boolean),
    errors: field(
      f,
      path,
      'errors',
      array((item, p) => {
        const e = object(item, p);
        return {
          line: field(e, p, 'line', integer),
          column: field(e, p, 'column', integer),
          at: field(e, p, 'at', string),
          message: field(e, p, 'message', string),
        };
      }),
    ),
    dashboard: field(f, path, 'dashboard', nullable(readDashboardFile)),
  };
};
