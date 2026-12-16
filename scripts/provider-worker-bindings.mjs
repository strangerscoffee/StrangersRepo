const providerWorkers = [
  { flag: 'STRANGERS_ROYAL_MAIL_TRACKING_WORKER', binding: 'ROYAL_MAIL_TRACKING_READ', service: 'strangers-royal-mail-tracking' },
  { flag: 'STRANGERS_DISPATCH_EMAIL_WORKER', binding: 'DISPATCH_EMAIL_DELIVERY', service: 'strangers-dispatch-email', queue: 'strangers-dispatch-email' },
  { flag: 'STRANGERS_SLACK_ORDERS_WORKER', binding: 'SLACK_ORDER_DELIVERY', service: 'strangers-slack-orders', queue: 'strangers-slack-orders' },
];

export function configureIntegrationBindings(config, env) {
  const isolated = providerWorkers.filter(({ flag }) => env[flag] === '1');
  if (isolated.length) {
    config.services = [...(config.services ?? []), ...isolated.map(({ binding, service }) => ({ binding, service }))];
  }
  const scheduler = env.STRANGERS_SCHEDULED_QUEUES === '1';
  const splitProviders = env.STRANGERS_SCHEDULED_PROVIDER_QUEUES === '1';
  if (splitProviders && !scheduler) throw new Error('Scheduled provider queues require STRANGERS_SCHEDULED_QUEUES=1.');
  if (!scheduler && env.STRANGERS_ENABLE_QUEUES !== '1') return;

  const producers = env.STRANGERS_ENABLE_QUEUES === '1' ? [
    { binding: 'DISPATCH_EMAIL_QUEUE', queue: 'strangers-dispatch-email' },
    { binding: 'SLACK_ORDERS_QUEUE', queue: 'strangers-slack-orders' },
    { binding: 'QUICKBOOKS_QUEUE', queue: 'strangers-quickbooks' },
  ] : [];
  const consumers = producers.filter(({ queue }) => !isolated.some(worker => worker.queue === queue)).map(({ queue }) => ({
    queue, max_batch_size: queue === 'strangers-quickbooks' ? 1 : 5, max_batch_timeout: 1, max_concurrency: 1, max_retries: 3,
    dead_letter_queue: 'strangers-integration-recovery',
  }));
  if (scheduler) {
    const lanes = ['operations', 'accounts', 'delivery', 'maintenance'];
    if (splitProviders) lanes.push('quickbooks', 'royal-mail', 'reporting');
    for (const lane of lanes) {
      const queue = 'strangers-scheduled-' + lane;
      producers.push({ binding: 'SCHEDULED_' + lane.toUpperCase().replaceAll('-', '_') + '_QUEUE', queue });
      consumers.push({ queue, max_batch_size: 1, max_batch_timeout: 1, max_concurrency: 1, max_retries: 3,
        dead_letter_queue: 'strangers-integration-recovery' });
    }
  }
  config.queues = { producers, consumers };
}
