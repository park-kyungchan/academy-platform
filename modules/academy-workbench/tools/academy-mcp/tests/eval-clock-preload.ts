import {setSystemTime} from 'bun:test';

// The clock of the recording driver in tests/eval-record.test.ts: the driver is launched with this preload and
// EVAL_CLOCK, an ISO 8601 time, outside the lesson window (specs/academy-mcp/eval-replay.md R12) unless a test
// sets one inside it. The live window rule is unchanged; no flag of the driver changes it.
const clock=process.env.EVAL_CLOCK;
if(clock)setSystemTime(new Date(clock));
