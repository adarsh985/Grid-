import 'dotenv/config';
import http from 'http';
import { Server } from 'socket.io';
import { createApp } from './app';
import { verifyToken } from './auth';
import { createPool, migrate } from './db';
import { HttpMlClient } from './mlClient';
import { ingestReadings } from './ingest';
import { seedDatabase } from './seed';

async function main() {
  const port = Number(process.env.PORT ?? 4000);
  const jwtSecret = process.env.JWT_SECRET;
  const dbUrl = process.env.DATABASE_URL;
  if (!jwtSecret || !dbUrl) throw new Error('JWT_SECRET and DATABASE_URL must be set (see .env.example)');

  const db = createPool(dbUrl);
  // Postgres may still be starting under docker compose; retry briefly.
  for (let i = 0; ; i++) {
    try {
      await migrate(db);
      break;
    } catch (e) {
      if (i >= 30) throw e;
      console.log('[db] waiting for postgres...');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  if (process.env.AUTO_SEED !== 'false') {
    const seeded = await seedDatabase(db);
    console.log('[seed] startup check:', seeded);
  }

  const server = http.createServer();
  const io = new Server(server, { cors: { origin: process.env.CORS_ORIGIN ?? '*' } });
  io.use((socket, next) => {
    try {
      socket.data.user = verifyToken(String(socket.handshake.auth?.token ?? ''), jwtSecret);
      next();
    } catch {
      next(new Error('unauthorized'));
    }
  });

  const ml = new HttpMlClient(process.env.ML_SERVICE_URL ?? 'http://localhost:8000');
  const emitter = { emit: (event: string, payload: unknown) => io.emit(event, payload) };

  const app = createApp({
    db,
    ml,
    emitter,
    jwtSecret,
    ingestApiKey: process.env.INGEST_API_KEY ?? '',
    corsOrigin: process.env.CORS_ORIGIN,
  });
  server.on('request', app);
  server.listen(port, () => console.log(`GridSense backend listening on :${port}`));

  if (process.env.ENABLE_IN_PROCESS_SIMULATOR === 'true') {
    const intervalMs = Math.max(2000, Number(process.env.SIMULATOR_INTERVAL_MS ?? 5000));
    const faultProb = Number(process.env.SIMULATOR_FAULT_PROB ?? 0.04);
    const energy = Array.from({ length: 20 }, (_, i) => 1200 + i * 180);
    let tick = 0;

    setInterval(() => {
      const ts = new Date().toISOString();
      const batch = Array.from({ length: 20 }, (_, i) => {
        const meterId = `MTR-${String(i + 1).padStart(3, '0')}`;
        const baseI = 11.5 + (i % 7) * 2.4;
        const j = () => (Math.random() - 0.5) * 0.6;
        let va = 230 + j();
        let vb = 230 + j();
        let vc = 230 + j();
        let ia = baseI + Math.sin(tick / 4 + i) * 0.5;
        let ib = baseI * 0.99 + Math.cos(tick / 4 + i) * 0.5;
        let ic = baseI * 1.01 + Math.sin(tick / 3 - i) * 0.5;
        let pf = 0.95 + (Math.random() - 0.5) * 0.008;
        let faultLabel = 'normal';

        if (Math.random() < faultProb) {
          const r = Math.random();
          if (r < 0.35) {
            faultLabel = 'power_theft';
            ia *= 0.45;
            ib *= 0.46;
            ic *= 0.44;
          } else if (r < 0.7) {
            faultLabel = 'phase_imbalance';
            ib *= 1.42;
            vb = 217.5;
          } else {
            faultLabel = 'voltage_sag';
            va = 195.2;
            vb = 196.1;
            vc = 195.6;
          }
        }

        const kw = ((va * ia + vb * ib + vc * ic) * pf) / 1000;
        energy[i] = +(energy[i] + (kw * intervalMs) / 3_600_000).toFixed(3);
        return {
          timestamp: ts,
          meter_id: meterId,
          voltage_a: +va.toFixed(2),
          voltage_b: +vb.toFixed(2),
          voltage_c: +vc.toFixed(2),
          current_a: +Math.max(0.5, ia).toFixed(2),
          current_b: +Math.max(0.5, ib).toFixed(2),
          current_c: +Math.max(0.5, ic).toFixed(2),
          power_factor: +pf.toFixed(3),
          frequency: +(50 + (Math.random() - 0.5) * 0.03).toFixed(3),
          active_energy_kwh: energy[i],
          fault_label: faultLabel,
        };
      });
      tick += 1;
      void ingestReadings(db, ml, emitter, batch).catch((err) => {
        console.warn('[in-process-sim] tick failed:', (err as Error).message);
      });
    }, intervalMs);
    console.log(`[in-process-sim] streaming 20 meters every ${intervalMs}ms (faultProb=${faultProb})`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
