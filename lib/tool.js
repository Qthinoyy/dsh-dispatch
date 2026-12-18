/**
 * Local tool adapter: the same declarative parameter spec the first-party
 * `defineTool` accepts, converted to the JSON Schema a Host registry expects.
 * Vendored so this bundle imports no @deepseek-ai package and loads from a
 * linked directory.
 */

export class ToolArgsError extends Error {
  constructor(issues) {
    const list = Array.isArray(issues) ? issues : [String(issues)]
    super(list.join('; '))
    this.name = 'ToolArgsError'
    this.code = 'TOOL_ARGS_INVALID'
    this.issues = list
  }
}

function schemaOf(spec) {
  if (spec === undefined || spec === null) return { type: 'string' }
  const out = { type: spec.type || 'string' }
  if (spec.description !== undefined) out.description = spec.description
  if (spec.enum !== undefined) out.enum = spec.enum
  if (spec.items !== undefined) out.items = schemaOf(spec.items)
  if (spec.type === 'object') {
    const properties = {}
    const required = []
    for (const [key, child] of Object.entries(spec.properties || {})) {
      properties[key] = schemaOf(child)
      if (child && child.required === true) required.push(key)
    }
    out.properties = properties
    if (required.length > 0) out.required = required
  }
  if (spec.additionalProperties !== undefined) out.additionalProperties = spec.additionalProperties
  return out
}

function validate(spec, value) {
  const issues = []
  const properties = spec.properties || {}
  const args = value && typeof value === 'object' ? value : {}
  for (const [key, child] of Object.entries(properties)) {
    const field = args[key]
    if (field === undefined || field === null) {
      if (child && child.required === true) issues.push(`${key} is required`)
      continue
    }
    const type = child ? child.type : 'string'
    if (type === 'string' && typeof field !== 'string') issues.push(`${key} must be a string`)
    else if (type === 'boolean' && typeof field !== 'boolean') issues.push(`${key} must be a boolean`)
    else if (type === 'array' && !Array.isArray(field)) issues.push(`${key} must be an array`)
    else if (type === 'number' && typeof field !== 'number') issues.push(`${key} must be a number`)
    if (child && Array.isArray(child.enum) && !child.enum.includes(field)) {
      issues.push(`${key} must be one of ${child.enum.join(', ')}`)
    }
  }
  return issues
}

/**
 * Build a registry-ready tool definition.
 * @param options - name, description, declarative parameters, output, execute.
 */
export function defineTool(options) {
  const spec = { type: 'object', properties: options.parameters || {} }
  const parameters = schemaOf(spec)
  // The Host validates output.schema as JSON Schema too, so it takes the same
  // conversion: per-property `required: true` becomes the parent's required list.
  const outputSchema = schemaOf(options.output.schema)
  return {
    name: options.name,
    description: options.description,
    parameters,
    ...(options.host === undefined ? {} : { host: options.host }),
    output: {
      schema: outputSchema,
      render: (args, value) => options.output.render(args, value),
    },
    async execute(args, exec) {
      const issues = validate(spec, args)
      if (issues.length > 0) throw new ToolArgsError(issues)
      return options.execute(args, exec)
    },
  }
}
