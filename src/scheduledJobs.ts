// Run the existing quarter-hour work on the hour and QuickBooks history two minutes later.
// One Cron Trigger serves both, while each invocation gets its own database allowance.
export const quarterHourJobs = '0,2,15,17,30,32,45,47 * * * *';

export function scheduledJob(cron: string, scheduledTime: number): string | null {
  if (cron !== quarterHourJobs) return cron;
  const minute = new Date(scheduledTime).getUTCMinutes() % 15;
  if (minute === 0) return '*/15 * * * *';
  return minute === 2 ? 'quickbooks-history' : null;
}
