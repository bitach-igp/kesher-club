// Thin wrapper over the AWS SDK for JavaScript v3 modular client (SESv2). Authentication is the
// default credential chain (the task IAM role in AWS; no keys, no secrets, nothing in config).
// Everything vendor-shaped stays in this file; the adapter sees only `SesClientLike`.
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';

interface SesContent {
  Data: string;
  Charset?: string;
}

/** The SESv2 `SendEmail` input the adapter uses (a structural subset of `SendEmailCommandInput`). */
export interface SesSendInput {
  FromEmailAddress: string;
  Destination: { ToAddresses: string[] };
  Content: { Simple: { Subject: SesContent; Body: { Html: SesContent; Text?: SesContent } } };
  EmailTags: { Name: string; Value: string }[];
  ConfigurationSetName?: string;
}

export interface SesClientLike {
  sendEmail(input: SesSendInput): Promise<{ messageId: string }>;
}

/** The part of `SESv2Client` that `wrapSesV2` needs. */
export interface SesV2Sender {
  send(command: SendEmailCommand): Promise<{ MessageId?: string | undefined }>;
}

export function wrapSesV2(sdk: SesV2Sender): SesClientLike {
  return {
    async sendEmail(input) {
      const res = await sdk.send(new SendEmailCommand(input));
      if (!res.MessageId) throw new Error('SES accepted the message but returned no MessageId');
      return { messageId: res.MessageId };
    },
  };
}

/** The SDK client. One attempt per send: an SDK retry after a lost response could send the email twice (SendEmail has no idempotency key). */
export function sesV2Client(opts: { region: string }): SESv2Client {
  return new SESv2Client({ region: opts.region, maxAttempts: 1 });
}

/** Builds the client without a network call; credentials are resolved lazily by the default chain. */
export function createSesClient(opts: { region: string }): SesClientLike {
  return wrapSesV2(sesV2Client(opts));
}
