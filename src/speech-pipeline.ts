const maxSentenceLength = 240;
const speechConcurrency = 2;
const sentenceEnd = /[。！？；]/u;
const punctuationBoundary = /[ 。！？；，、,.!?;:]/u;
const urls = ['https://', 'http://'];

export class SpeechSanitizer {
  private pending = '';
  private inFence = false;
  private inUrl = false;
  private lineStart = true;

  constructor(private readonly emit: (text: string) => void) {}

  push(delta: string) {
    this.pending += delta;
    this.scan(false);
  }

  flush() {
    this.scan(true);
  }

  private scan(final: boolean) {
    let offset = 0;
    while (offset < this.pending.length) {
      const rest = this.pending.slice(offset);
      const char = String.fromCodePoint(rest.codePointAt(0)!);
      if (this.inUrl) {
        if (!/\s|[。！？；，]/u.test(char)) {
          offset += char.length;
          continue;
        }
        this.inUrl = false;
      }
      if (char === '`') {
        if (!final && rest.length < 3 && /^`+$/u.test(rest)) break;
        if (rest.startsWith('```')) {
          this.inFence = !this.inFence;
          offset += 3;
          continue;
        }
      }
      if (this.inFence) {
        if (char === '\n' || char === '\r') this.lineStart = true;
        offset += char.length;
        continue;
      }
      if (!final && rest.length === 1 && /[\uD800-\uDBFF]/u.test(char)) break;

      const lower = char.toLowerCase() === 'h' ? rest.slice(0, 8).toLowerCase() : '';
      const url = lower && urls.find(prefix => lower.startsWith(prefix));
      if (url) {
        this.inUrl = true;
        offset += url.length;
        continue;
      }
      if (!final && lower && urls.some(prefix => prefix.startsWith(lower))) break;

      if (this.lineStart) {
        const marker = /^(?:#{1,6}|[-+*>]|\d{1,9}[.)])[^\S\r\n]+/u.exec(rest);
        if (marker) {
          offset += marker[0].length;
          continue;
        }
        if (!final && /^(?:#{1,6}|[-+*>]|\d{1,9}[.)]?)$/u.test(rest)) break;
      }
      if (char === '_' && !final && rest.length === 1) break;
      if (rest.startsWith('__')) {
        offset += 2;
        continue;
      }
      offset += char.length;
      if (char === '*' || char === '`') continue;
      if (char === '\n' || char === '\r') {
        this.lineStart = true;
        this.emit('\n');
      } else if (/\s/u.test(char)) {
        if (!this.lineStart) this.emit(' ');
      } else {
        this.lineStart = false;
        this.emit(char);
      }
    }
    this.pending = this.pending.slice(offset);
  }
}

export class SentenceSplitter {
  private text = '';
  private first = true;
  private readonly sanitizer = new SpeechSanitizer(char => this.append(char));

  constructor(private readonly emit: (text: string) => void) {}

  push(delta: string) {
    this.sanitizer.push(delta);
  }

  flush() {
    this.sanitizer.flush();
    this.splitAt(this.text.length);
  }

  private splitAt(end: number) {
    const sentence = this.text.slice(0, end).trim();
    this.text = this.text.slice(end).trimStart();
    if (!sentence) return;
    this.first = false;
    this.emit(sentence);
  }

  private append(char: string) {
    if (char === ' ' || char === '\n') {
      const text = this.text.trimEnd();
      if (!text) return;
      if (char === '\n' || /[.!?]$/u.test(text) || (this.first && [...text].length > 28 && text.endsWith(','))) {
        if ([...text.replace(/ /gu, '')].length >= 6) {
          this.splitAt(this.text.length);
          return;
        }
      }
      this.text = text + ' ';
    } else {
      this.text += char;
      if (this.text.length > maxSentenceLength) {
        let end = maxSentenceLength;
        while (end > maxSentenceLength / 2 && !punctuationBoundary.test(this.text[end - 1]!)) end--;
        if (end <= maxSentenceLength / 2) {
          end = maxSentenceLength;
          if (/[\uDC00-\uDFFF]/u.test(this.text[end]!)) end--;
        }
        this.splitAt(end);
      }
      if ((sentenceEnd.test(char) || (this.first && char === '，' && [...this.text].length > 28))
        && [...this.text.replace(/ /gu, '')].length >= 6) this.splitAt(this.text.length);
    }
  }
}

type SpeechMime = 'audio/mpeg' | 'audio/wav';
export type SpeechSynthesizer = (text: string, signal: AbortSignal) => Promise<{ mime: SpeechMime; data: Buffer }>;
export type SpeechChunk = { seq: number; text: string; mime: SpeechMime; data: string };

export class OrderedSpeechPipeline {
  private readonly controller = new AbortController();
  private readonly splitter = new SentenceSplitter(text => this.enqueue(text));
  private readonly queue: { seq: number; text: string }[] = [];
  private readonly results = new Map<number, SpeechChunk | undefined>();
  private readonly cancel = () => {
    this.controller.abort(this.signal.reason);
    this.queue.length = 0;
    this.results.clear();
    this.onIdle?.();
    this.signal.removeEventListener('abort', this.cancel);
  };
  private onIdle?: () => void;
  private finishing?: Promise<void>;
  private inFlight = 0;
  private submitted = 0;
  private next = 0;
  private emitted = 0;

  constructor(private readonly synthesize: SpeechSynthesizer, private readonly emit: (chunk: SpeechChunk) => void,
    private readonly signal: AbortSignal) {
    if (signal.aborted) this.cancel();
    else signal.addEventListener('abort', this.cancel, { once: true });
  }

  push(delta: string) {
    if (!this.controller.signal.aborted && !this.finishing) this.splitter.push(delta);
  }

  finish(maxWaitMs = 15_000, speechOverride?: string): Promise<void> {
    return this.finishing ??= this.drain(maxWaitMs, speechOverride);
  }

  private async drain(maxWaitMs: number, speechOverride?: string) {
    if (this.controller.signal.aborted) return;
    const timer = setTimeout(this.cancel, maxWaitMs);
    try {
      this.splitter.flush();
      await this.waitForIdle();
      if (!this.controller.signal.aborted && this.emitted === 0 && speechOverride) {
        let clean = '';
        const sanitizer = new SpeechSanitizer(char => { clean += char; });
        sanitizer.push(speechOverride);
        sanitizer.flush();
        const text = clean.replace(/\s+/gu, ' ').trim().slice(0, 500).replace(/[\uD800-\uDBFF]$/u, '');
        if (text) this.enqueue(text);
        await this.waitForIdle();
      }
    } finally {
      clearTimeout(timer);
      this.signal.removeEventListener('abort', this.cancel);
    }
  }

  private async waitForIdle() {
    if (!this.controller.signal.aborted && this.next !== this.submitted) {
      await new Promise<void>(resolve => { this.onIdle = resolve; });
      this.onIdle = undefined;
    }
  }

  private enqueue(text: string) {
    this.queue.push({ seq: this.submitted++, text });
    this.pump();
  }

  private pump() {
    while (!this.controller.signal.aborted && this.inFlight < speechConcurrency && this.queue.length) {
      this.inFlight++;
      const { seq, text } = this.queue.shift()!;
      void this.render(seq, text).catch(this.cancel);
    }
  }

  private async render(seq: number, text: string) {
    const signal = this.controller.signal;
    let chunk: SpeechChunk | undefined;
    try {
      const { mime, data } = await this.synthesize(text, signal);
      if (!signal.aborted) chunk = { seq, text, mime, data: data.toString('base64') };
    } catch {
      if (!signal.aborted) console.warn(JSON.stringify({ event: 'speech_chunk_error', seq }));
    } finally {
      this.inFlight--;
    }
    if (signal.aborted) return;
    this.results.set(seq, chunk);
    while (!signal.aborted && this.results.has(this.next)) {
      const ready = this.results.get(this.next);
      this.results.delete(this.next++);
      if (ready) {
        this.emitted++;
        this.emit(ready);
      }
    }
    if (this.next === this.submitted) this.onIdle?.();
    this.pump();
  }
}
