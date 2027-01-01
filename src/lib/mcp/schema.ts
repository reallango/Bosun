/** JSON Schemas for MCP tools, derived from the widget spec's parameter declarations. */
import type { ActionSpec, ParamSpec } from '@/lib/widgets/runtime/spec';
import { INSTANCE_ID_PATTERN } from '@/lib/audit/instance';
import type { JsonSchema, ObjectJsonSchema } from './types';

const SERVER_ID: JsonSchema = {
  type: 'string',
  minLength: 1,
  maxLength: 128,
  description: 'Server id (call servers_list to find one).',
};

export function paramSchema(p: ParamSpec): JsonSchema {
  const description = p.description;
  if (p.type === 'text') {
    return {
      type: 'string',
      maxLength: p.maxLength,
      ...(description ? { description } : {}),
      // The spec limits this to maxLines lines and may restrict each line; JSON Schema cannot express that portably.
      title: `Up to ${p.maxLines} line${p.maxLines === 1 ? '' : 's'}`,
    };
  }
  if (p.type === 'boolean') return { type: 'boolean', ...(description ? { description } : {}) };
  if (p.type === 'number') {
    return {
      type: p.integer ? 'integer' : 'number',
      minimum: p.min,
      maximum: p.max,
      ...(description ? { description } : {}),
    };
  }
  const pattern = typeof p.pattern === 'string' ? p.pattern : p.pattern?.default;
  return {
    type: 'string',
    maxLength: p.maxLength,
    ...(pattern ? { pattern } : {}),
    ...(p.values ? { enum: p.values } : {}),
    ...(description ? { description } : {}),
  };
}

function paramProperties(params: Record<string, ParamSpec>): { properties: JsonSchema; required: string[] } {
  const properties: JsonSchema = {};
  const required: string[] = [];
  for (const [name, spec] of Object.entries(params)) {
    properties[name] = paramSchema(spec);
    if (spec.default === undefined) required.push(name);
  }
  return { properties, required };
}

/** A dataset tool: server_id plus the dataset script's arguments. A parameter with a default may be left out. */
export function datasetInputSchema(params: Record<string, ParamSpec>, opts: { reveal?: boolean } = {}): ObjectJsonSchema {
  const { properties, required } = paramProperties(params);
  const reveal = opts.reveal ? {
    reveal_secrets: { type: 'boolean', description: 'Show the real values of secret-looking settings instead of sealed placeholders (written to the audit log).' },
  } : {};
  return {
    type: 'object',
    properties: {
      server_id: SERVER_ID,
      ...(properties as Record<string, JsonSchema>),
      ...reveal,
      // Level 36: which widget instance's stored settings fill the arguments this call leaves out. Without it the first
      // widget of the type on the server is used, which is not necessarily the one a person is looking at.
      widget_id: {
        type: 'string', maxLength: 64,
        description: 'Optional: the id of the widget instance whose stored settings fill the arguments this call leaves out. Use servers and widgets_list to find it; without it Bosun uses the first widget of this type on the server.',
      },
    },
    required: ['server_id', ...required],
    additionalProperties: false,
  };
}

/**
 * An action tool: server_id plus every declared parameter. A parameter with a default may be left out (the runtime
 * fills it in). Destructive actions also take the same `confirm: true` the REST action route requires.
 */
export function actionInputSchema(action: ActionSpec): ObjectJsonSchema {
  const properties: JsonSchema = { server_id: SERVER_ID };
  const required: string[] = ['server_id'];
  if (action.kind === 'terminal') {
    properties.ref = {
      type: 'string',
      minLength: 1,
      maxLength: 128,
      description: `The ${action.target && 'kind' in action.target ? action.target.kind : 'container or stack'} to open the terminal in (its name or id).`,
    };
    required.push('ref');
  } else {
    const { properties: params, required: paramNames } = paramProperties(action.params);
    Object.assign(properties, params);
    required.push(...paramNames);
    if (action.confirm || action.kind === 'power') {
      properties.confirm = {
        type: 'boolean',
        const: true,
        description: action.confirm
          ? `Must be true. ${action.confirm.title}${action.confirm.text ? ` ${action.confirm.text}` : ''}`
          : `Must be true. The server will ${action.power === 'shutdown' ? 'shut down' : 'restart'}; this action is logged.`,
      };
      required.push('confirm');
    }
    if (action.kind === 'script') {
      properties.widget_id = {
        type: 'string',
        description: 'Optional widget instance whose settings the action reads, when it uses any.',
      };
    }
    if (action.kind === 'script' || action.kind === 'command' || action.kind === 'power') {
      properties.instance_id = {
        type: 'string',
        pattern: INSTANCE_ID_PATTERN,
        minLength: 1,
        maxLength: 64,
        description: 'Optional test-lab instance id, stamped on the audit entries of this run. A label only: it changes no permission.',
      };
    }
  }
  return { type: 'object', properties, required, additionalProperties: false };
}
