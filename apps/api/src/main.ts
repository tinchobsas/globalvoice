import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { teeToLogFile } from './file-log';

async function bootstrap() {
  teeToLogFile();
  const app = await NestFactory.create(AppModule);
  app.enableCors({ origin: true });
  // Para que onModuleDestroy corra con Ctrl+C / el reinicio del watch: baja el Piper que levantó (C68).
  app.enableShutdownHooks();
  const port = process.env.PORT ?? 3002;
  await app.listen(port);
  console.log(`API escuchando en http://localhost:${port}`);
}

bootstrap();
