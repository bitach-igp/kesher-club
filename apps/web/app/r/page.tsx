// The public landing for a request link (T-1109): /r#<token>. A static page, no server and no cookies. Without JavaScript it says
// "someone has asked you for money, join the app first" and nothing else. With JavaScript, /request-link.js reads the token from the
// URL fragment (which a browser never sends to the CDN), asks the public preview endpoint for the requester's first name and last
// initial and the amount, and writes them as text. It sends the person to join; nothing is paid here (REQ-PAY-004).
import { Bilingual } from '../bilingual.tsx';
import { COPY } from '../../src/copy.ts';
import { JOIN_APP_URL, loadBuildConfig } from '../../src/site-config.ts';

export const metadata = { title: 'Request · Kesher Club', robots: { index: false, follow: false }, referrer: 'no-referrer' as const };

export default function RequestLinkPage() {
  const api = loadBuildConfig(process.env).legalApiUrl;
  return (
    <div id="request-link" data-api={api}>
      <Bilingual
        as="section"
        render={(lang) => (
          <>
            <h1>{COPY[lang].reqTitle}</h1>
            <p data-rl="generic">{COPY[lang].reqGeneric}</p>
            <p data-rl="preview" hidden>
              <span className="lead">
                <span data-rl-name data-fallback={COPY[lang].reqSomeone}>
                  {COPY[lang].reqSomeone}
                </span>{' '}
                {COPY[lang].reqAsks} <strong data-rl-amount />
              </span>
              <br />
              <span className="muted">{COPY[lang].reqNext}</span>
            </p>
            <p data-rl="gone" hidden>
              {COPY[lang].reqGone}
            </p>
            <p>
              <a className="button" href={JOIN_APP_URL} rel="noopener noreferrer">
                {COPY[lang].reqJoin}
              </a>
            </p>
          </>
        )}
      />
      <script src="/request-link.js" defer />
    </div>
  );
}
