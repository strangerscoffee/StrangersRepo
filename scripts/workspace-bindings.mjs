// Build-time switches. Leave the original binding unchanged unless explicitly
// configured. Employee-session changes also require a coordinated session drain.
export function configureWorkspaceBindings(config, env) {
  const settings = [
    ['STRANGERS_WORKSPACE_READ_MODE', 'WORKSPACE_READ_MODE', ['direct', 'optimised']],
    ['STRANGERS_STAFF_HOST_SESSIONS', 'STAFF_HOST_SESSIONS', ['0', '1', '2']],
  ];
  for (const [variable, key, allowed] of settings) {
    const value = env[variable];
    if (value === undefined) continue;
    if (!allowed.includes(value)) throw Error('Invalid ' + variable);
    config.vars = { ...config.vars, [key]: value };
  }
  const dataset = env.STRANGERS_WORKSPACE_METRICS;
  if (dataset !== undefined) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(dataset)) throw Error('Invalid workspace metrics dataset');
    config.analytics_engine_datasets = [
      ...(config.analytics_engine_datasets ?? []).filter(entry => entry.binding !== 'WORKSPACE_METRICS'),
      { binding: 'WORKSPACE_METRICS', dataset },
    ];
  }
}
