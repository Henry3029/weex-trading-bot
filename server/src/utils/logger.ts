import { promises as fs } from 'fs';

export interface ExecutionRecord {
  mode: string;
  asset: string;
  action: string;
  executionPrice: number;
  status: string;
}

async function writeLog(logEntry: string): Promise<void> {
  try {
    await fs.appendFile('ai_decisions.log', `${logEntry}\n`);
  } catch (err) {
    console.error('Failed to write to log file:', err);
  }
}

export function logAIDecision(
  reason: string,
  messageOrRecord: string | ExecutionRecord,
  executionRecord?: ExecutionRecord
): void {
  const timestamp = new Date().toLocaleTimeString();
  const details = typeof messageOrRecord === 'string' ? messageOrRecord : '';
  const record = typeof messageOrRecord === 'string' ? executionRecord : messageOrRecord;

  const logEntry = [
    '==================================================',
    `[AI DECISION LOG] - ${timestamp}`,
    '--------------------------------------------------',
    `• DECISION REASON: ${reason}`,
    ...(details ? [`• DETAILS        : ${details}`] : []),
    ...(record ? [`• EXECUTION REC  : ${JSON.stringify(record)}`] : []),
    '==================================================',
  ].join('\n');

  console.log(logEntry);
  void writeLog(logEntry);
}
