import { Body, Controller, Headers, HttpCode, Inject, Post } from '@nestjs/common';
import { Public, SkipOriginCheck } from '../auth/actor.js';
import { WebhookService } from './webhook.service.js';

/**
 * `POST /api/webhooks/asaas`. Called by Asaas, never by a browser: no session and no `Origin`
 * (the global origin check is skipped for this one route); the shared secret in the
 * `asaas-access-token` header is the whole authentication. The JSON body is limited to 100 kB by
 * the global parser. The answer is always `{ received: true }` once stored, duplicates included.
 */
@Controller('webhooks')
export class WebhookController {
  constructor(@Inject(WebhookService) private readonly webhooks: WebhookService) {}

  @Post('asaas')
  @Public()
  @SkipOriginCheck()
  @HttpCode(200)
  async asaas(
    @Headers('asaas-access-token') token: string | undefined,
    @Body() body: unknown,
  ): Promise<{ received: true }> {
    await this.webhooks.receive(token, body);
    return { received: true };
  }
}
