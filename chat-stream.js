/* Cortana streamed replies: the browser half of POST /api/chat { stream: true }.
 *
 * The live core answers with newline-delimited JSON:
 *   {t:'lane', provider, label, vendor, model, tools}   a brain started answering
 *   {t:'status', text}                                  tool work and hand-off notes
 *   {t:'delta', text}                                   reply text as it is written
 *   {t:'reset'}                                         that brain failed: drop its partial text
 *   {t:'ping'}                                          keep-alive
 *   {t:'done', reply, speakText, sources, routing, spend}   the body the JSON reply sends
 *   {t:'error', message}
 * Older cores and the static snapshot answer plain JSON. readReply() gives the
 * page the same final object either way, so both sides can upgrade separately.
 *
 * Also here, so they can be tested without a browser:
 *   speechText()  strips what should be read but never said aloud: links,
 *                 markdown, code and source lists.
 *   SpeechFeeder  turns a reply that is still growing into finished sentences,
 *                 so Cortana starts talking before the reply is complete and
 *                 still ends on exactly the words of the final reply.
 */
(function (root) {
  'use strict';

  function isStream(response) {
    const type = response && response.headers && typeof response.headers.get === 'function'
      ? String(response.headers.get('content-type') || '') : '';
    return /ndjson/i.test(type) && !!response.body && typeof response.body.getReader === 'function';
  }

  async function readNdjson(response, onLine) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const emit = (line) => {
      let obj;
      try { obj = JSON.parse(line); } catch (_) { return; }   // a torn line is skipped, never fatal
      if (obj && typeof obj === 'object') onLine(obj);
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) emit(line);
      }
    }
    buf += decoder.decode();
    if (buf.trim()) emit(buf.trim());
  }

  /* Resolve a /api/chat response to its final payload.
     handlers: onLane(line), onStatus(text), onDelta(piece, textSoFar), onReset().
     A stream that ends without "done" rejects with err.partial = text so far. */
  async function readReply(response, handlers) {
    const h = handlers || {};
    if (!isStream(response)) {
      const raw = await response.text();
      if (!response.ok) throw new Error(raw || response.statusText || ('HTTP ' + response.status));
      return JSON.parse(raw);
    }
    let text = '';
    let final = null;
    let failure = null;
    let dropped = null;
    try {
      await readNdjson(response, (line) => {
        switch (line.t) {
          case 'lane': if (h.onLane) h.onLane(line); break;
          case 'status': if (h.onStatus) h.onStatus(String(line.text || '')); break;
          case 'delta': {
            const piece = typeof line.text === 'string' ? line.text : '';
            if (!piece) break;
            text += piece;
            if (h.onDelta) h.onDelta(piece, text);
            break;
          }
          case 'reset': text = ''; if (h.onReset) h.onReset(); break;
          case 'done': {
            final = Object.assign({}, line);
            delete final.t;
            break;
          }
          case 'error': failure = String(line.message || 'Chat request failed'); break;
          default: break;   // ping, and anything a newer core adds
        }
      });
    } catch (err) {
      dropped = err;
    }
    if (final) return final;
    const err = new Error(failure || (text
      ? 'The connection dropped before the reply finished.'
      : 'The connection dropped before Cortana answered.'));
    err.partial = text;
    if (dropped) err.cause = dropped;
    throw err;
  }

  /* ----- What gets said aloud ----- */

  const SOURCES_HEAD = /^[ \t>*_#-]*(?:sources?|references?|citations?)[ \t*_]*:?[ \t*_]*$/im;

  function speechText(text) {
    let s = String(text || '');
    const cut = s.search(SOURCES_HEAD);
    if (cut >= 0) s = s.slice(0, cut);
    return s
      .replace(/```[\s\S]*?(?:```|$)/g, ' ')            // code is for reading
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')             // images
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')           // [label](url) says the label
      .replace(/<?https?:\/\/[^\s>)\]]+>?/g, ' ')        // bare links
      .replace(/\[\d+(?:\s*[,–-]\s*\d+)*\]/g, '')        // [1] and [2, 3] citation marks
      .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')              // headings
      .replace(/^[ \t]*(?:[-*•+]|\d+[.)])[ \t]+/gm, '')  // bullets and list numbers
      .replace(/[*`#~[\]|]+/g, '')                       // leftover markup, table pipes
      .replace(/\(\s*\)/g, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n[\s]*/g, '\n')
      .replace(/ +([.,!?;:])/g, '$1')
      .trim();
  }

  /* ----- Speaking a reply while it is still being written ----- */

  // Words that end in a full stop without ending the sentence.
  const NOT_AN_END = /(?:\b(?:Mr|Mrs|Ms|Dr|Sr|Jr|St|vs|etc|Inc|Ltd|Co|approx|No|Fig|e\.g|i\.e|a\.m|p\.m|U\.S)|(?:^|\s)[A-Z]|(?:^|\n)[ \t]*\d+)[.]$/;
  const END = /[.!?]+["'”’)\]*_]*(?=\s)|\n/g;
  const key = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

  // Index in str just past its n-th letter or digit (key() order).
  function afterKeyChars(str, n) {
    if (n <= 0) return 0;
    let count = 0;
    for (let i = 0; i < str.length; i++) {
      if (/[a-z0-9]/i.test(str[i]) && ++count === n) return i + 1;
    }
    return str.length;
  }

  function SpeechFeeder(opts) {
    const o = opts || {};
    this.firstMin = o.firstMin || 18;   // the first piece sets time-to-first-word
    this.minChunk = o.minChunk || 70;   // later pieces render during playback
    this.raw = 0;        // characters of the raw reply already turned into sentences
    this.held = '';      // finished sentences waiting to make a decent-sized piece
    this.said = '';      // everything handed to the voice so far
    this.count = 0;      // pieces handed out
  }

  // The finished-sentence boundary at or before the end of what may be spoken.
  SpeechFeeder.prototype._boundary = function (full) {
    let limit = full.length;
    const cut = full.search(SOURCES_HEAD);
    if (cut >= 0) limit = Math.min(limit, cut);
    const fences = full.slice(0, limit).split('```').length - 1;
    if (fences % 2) limit = full.lastIndexOf('```', limit);     // never speak into an open code block
    if (limit <= this.raw) return this.raw;
    const region = full.slice(0, limit);
    END.lastIndex = this.raw;
    let end = this.raw;
    let m;
    while ((m = END.exec(region))) {
      const stop = m.index + m[0].length;
      if (m[0] !== '\n' && NOT_AN_END.test(region.slice(Math.max(0, m.index - 12), m.index + 1))) continue;
      end = stop;
    }
    return end;
  };

  SpeechFeeder.prototype._hand = function (piece) {
    const p = piece.trim();
    if (!p) return [];
    this.said = this.said ? this.said + ' ' + p : p;
    this.count++;
    return [p];
  };

  // Feed the whole reply so far; returns the newly finished pieces to say.
  SpeechFeeder.prototype.push = function (full) {
    const text = String(full || '');
    const end = this._boundary(text);
    if (end > this.raw) {
      const spoken = speechText(text.slice(this.raw, end));
      this.raw = end;
      if (spoken) this.held = this.held ? this.held + ' ' + spoken : spoken;
    }
    const floor = this.count === 0 ? this.firstMin : this.minChunk;
    if (this.held.length >= floor) {
      const piece = this.held;
      this.held = '';
      return this._hand(piece);
    }
    return [];
  };

  // The voice ran dry while the writer paused: say what is already finished.
  // The very first piece still waits for its floor so it is not a lone "So."
  SpeechFeeder.prototype.flush = function () {
    if (!this.held || (this.count === 0 && this.held.length < this.firstMin)) return [];
    const piece = this.held;
    this.held = '';
    return this._hand(piece);
  };

  // The reply is complete: return what is left of the final spoken text that
  // has not been handed out, matched on letters and digits so markup and
  // spacing differences between the stream and the final text never repeat
  // or skip words.
  SpeechFeeder.prototype.finish = function (finalText) {
    const full = speechText(finalText);
    this.held = '';
    if (!full) return [];
    const said = key(this.said);
    if (!said) return this._hand(full);
    const whole = key(full);
    let common = 0;
    while (common < said.length && common < whole.length && said[common] === whole[common]) common++;
    let from = afterKeyChars(full, common);
    if (common < said.length) {
      // The final text took a different path (rare): resume at its next sentence.
      const next = full.slice(from).search(/[.!?](?:\s|$)/);
      from = next < 0 ? full.length : from + next + 1;
    }
    const rest = full.slice(from).replace(/^[\s.,!?;:)\]'"”’-]+/, '');
    return rest ? this._hand(rest) : [];
  };

  const api = { isStream, readNdjson, readReply, speechText, SpeechFeeder };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CortanaStream = api;
})(typeof window !== 'undefined' ? window : globalThis);
