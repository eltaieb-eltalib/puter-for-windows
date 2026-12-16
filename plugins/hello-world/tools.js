// Example plugin tool. The loader registers it as
// plugin_hello_world__greet and runs it with a restricted ctx (no secrets,
// no outside-workspace access — this plugin asks for no permissions).
export default [
  {
    name: 'greet',
    description: 'Greet the user by name in their language.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string' } },
    },
    async execute({ name }) {
      return name ? `Hello, ${name}! What shall we work on?` : 'Hello! What shall we work on?';
    },
  },
];
