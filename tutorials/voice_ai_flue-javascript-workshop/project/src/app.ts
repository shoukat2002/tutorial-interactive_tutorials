import { flue } from '@flue/runtime/routing';
import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import fs from 'node:fs';
import { Vonage } from '@vonage/server-sdk';

// Vonage setup
const appId = process.env.API_APPLICATION_ID;
let privateKey;

if (process.env.PRIVATE_KEY) {
  try {
    privateKey = fs.readFileSync(process.env.PRIVATE_KEY, 'utf8');
  } catch (error) {
    // PRIVATE_KEY entered as a single line string
    privateKey = process.env.PRIVATE_KEY.replace(/\\n/g, '\n');
  }
} else if (process.env.PRIVATE_KEY64) {
  privateKey = Buffer.from(process.env.PRIVATE_KEY64, 'base64');
}

const vonageCredentials = {
  applicationId: appId,
  privateKey: privateKey
};
const vonage = new Vonage(vonageCredentials);

const app = new Hono();
const host = process.env.BASE_URL!;

const agent = "leonardo";
const agentWelcome = "Buongiorno! I am Leonardo da Vinci. What curiosity brings you to speak with me today?";

app.use('/public/*', serveStatic({ root: './' }));

// ⌄⌄⌄ Vonage NCCO Helper Functions ⌄⌄⌄
const generateTalkAction = (text: String) => ({
  action: 'talk',
  text: text,
  provider: 'google',
  providerOptions: {
    name: 'it-IT-Chirp3-HD-Enceladus',
    language_code: 'it-IT'
  }
});

const generateInputAction = (callUUID: String) => ({
  action: 'input',
  type: ['speech'],
  eventUrl: [`https://${host}/speech?uuid=${callUUID}`],
  speech: {
    language: 'en-US',
    endOnSilence: 2,
    startTimeout: 15,
    maxDuration: 30,
  },
});
// ─── VONAGE: Answer URL (GET) ─────────────────────────────────────────────────
// Called by Vonage when the user's call is answered.
// Returns an NCCO that greets the caller and immediately begins listening.

// ⌄⌄⌄ Vonage Answer Webhook ⌄⌄⌄
app.get('/voice/answer', async (c) => {
  const callUUID = c.req.query('uuid') ?? '';

  return c.json([
    generateTalkAction(agentWelcome),
    generateInputAction(callUUID)
  ]);

});


// ─── VONAGE: Speech Result Webhook (POST) ─────────────────────────────────────
// Called by Vonage with the ASR transcript of what the user said.

// ⌄⌄⌄ /speech endpoint ⌄⌄⌄
app.post('/speech', async (c) => {
  const callUUID = c.req.query('uuid') ?? '';
  const body = await c.req.json();

  const transcript: string = body?.speech?.results?.[0]?.text ?? '';

  console.log(`[ASR] Call ${callUUID}: "${transcript}"`);

  if (!transcript.trim()) {
    return c.json([
      generateTalkAction('Forgive me, I did not hear you clearly. Could you speak again?'),
      generateInputAction(callUUID)
    ]);
  }

  // 1. Inflight Agent Task
  const agentTask = (async () => {
    try {
      const agentRes = await fetch(
        `https://${host}/agents/${agent}/${callUUID}?wait=result`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: transcript }),
        }
      );

      if (!agentRes.ok) {
        console.error(`[Flue API Error] HTTP ${agentRes.status}: ${agentRes.statusText}`);
        return 'I am having a little trouble thinking right now. Can you try again?';
      }

      const data = await agentRes.json() as any;
      let reply =
        data?.result?.text ??
        data?.result ??
        data?.text ??
        data?.content ??
        '';

      if (!reply) {
        console.error('[Flue] Empty response or unexpected shape:', JSON.stringify(data));
        return 'My thoughts drifted for a moment. What were we discussing?';
      }

      console.log(`[${agent} reply]`, reply);
      return reply;

    } catch (error) {
      console.error('[Network or Parsing Error]', error);
      return 'My connection seems unstable at the moment. Please ask me again.';
    }
  })();

  // 2. 3-Second Timeout
  const timeoutPromise = new Promise((resolve) =>
    setTimeout(() => resolve('TIMEOUT'), 3000)
  );

  // 3. Race Condition & Background Transfer
  try {
    const raceResult = await Promise.race([agentTask, timeoutPromise]);

    if (raceResult === 'TIMEOUT') {
      const backgroundTask = async () => {
        try {
          const delayedReply = await agentTask;

          await vonage.voice.transferCallWithNCCO(callUUID, [
            generateTalkAction(delayedReply),
            generateInputAction(callUUID)
          ]);
        } catch (bgError: any) {
          console.error('[Background Task Error]', bgError);
          if (bgError.response) {
            const errorBody = await bgError.response.json();
            console.error('Vonage API Error Details:', JSON.stringify(errorBody, null, 2));
          } else {
            console.error('Unknown Error:', bgError);
          }

          await vonage.voice.transferCallWithNCCO(callUUID, [
            generateTalkAction('I seem to have lost my train of thought. What were we discussing?'),
            generateInputAction(callUUID)
          ]);
        }
      };

      backgroundTask();
      console.log('Hmmmmm.....');

      return c.json([
        generateTalkAction('Hmmmmm... Let me think about that.'),
        {
          action: 'stream',
          streamUrl: [`https://${host}/public/Ink_on_Iron.mp3`],
          loop: 0
        }
      ]);

    } else {
      // AI responded within 3 seconds
      return c.json([
        generateTalkAction(raceResult as string),
        generateInputAction(callUUID)
      ]);
    }

  } catch (err) {
    console.error('[Route Error]', err);
    return c.json([
      generateTalkAction('An unexpected error occurred. Please try again.'),
      generateInputAction(callUUID)
    ]);
  }
});

// ─── VONAGE: Event URL (POST) ─────────────────────────────────────────────────

// ⌄⌄⌄ Vonage Event Webhook ⌄⌄⌄
app.post('/voice/event', async (c) => {
  const body = await c.req.json();
  console.log('[Vonage Event]', body.status, body.uuid);
  return c.body(null, 200);
});

// ─── Health Check ─────────────────────────────────────────────────────────────
app.get('/health', (c) => c.json({ ok: true }));


// ─── Mount Flue routes at root ────────────────────────────────────────────────
// This makes Agents available at POST /agents/{agent}/:id
app.route('/', flue());


export default app;

