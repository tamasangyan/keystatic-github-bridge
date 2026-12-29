// @ts-nocheck -- fixture is typechecked by its own Next.js tsconfig during `next build`.
import { createRouteHandlers } from 'keystatic-github-bridge/next';
import { createFixtureBridgeConfig } from '../../../../fixture-config';

const handlers = createRouteHandlers(createFixtureBridgeConfig());

export const runtime = 'nodejs';
export const GET = handlers.GET;
export const POST = handlers.POST;
