import type { Episode, EpisodePage, Message, Proactive } from './api.ts';

export type Entry = Message | Proactive;
export type History = Pick<EpisodePage, 'episodes' | 'nextBefore' | 'historyVersion'>;

export function followLatest(following: boolean, lastTop: number, viewport: Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>) {
  // An image or card can grow between a programmatic scroll and its event.
  // Only upward movement away from the bottom should disengage follow.
  const { scrollHeight, scrollTop, clientHeight } = viewport;
  return scrollHeight - scrollTop - clientHeight < 90 || (following && scrollTop >= lastTop - 1);
}

export function latestHistory(page: EpisodePage, previous?: History): History {
  const episodes = [...page.episodes].reverse();
  const overlap = previous?.episodes.findIndex(item => item.episode_id === episodes[0]?.episode_id) ?? -1;
  // A long disconnect can replace the entire latest page. Its cursor must
  // replace the old one too, or scrolling back skips the intervening turns.
  if (!previous || overlap < 0 || !page.hasMore) {
    return { episodes, nextBefore: page.hasMore ? page.nextBefore : undefined, historyVersion: page.historyVersion };
  }
  return { episodes: [...previous.episodes.slice(0, overlap), ...episodes],
    nextBefore: previous.nextBefore, historyVersion: page.historyVersion };
}

// The server retains the latest 200 events per principal in sequence order.
export function addNotification(previous: Proactive[], event: Proactive) {
  if (previous.some(item => item.id === event.id)) return previous;
  return [...previous.slice(-199), event];
}

// Preserve Pi's branch order and keep notifications out of the A2UI transcript.
export function timeline(episodes: Episode[], live: Message[], notifications: Proactive[], hasMore: boolean) {
  const earliest = hasMore && episodes.length ? episodes[0].started_at : -Infinity;
  const events = notifications.map(event => ({ event, time: Date.parse(event.createdAt) }))
    .filter(item => item.time >= earliest).sort((a, b) => a.time - b.time);
  let index = 0;
  function appendUntil(entries: Entry[], time: number) {
    while (index < events.length && events[index].time < time) entries.push(events[index++].event);
  }
  function interleave(messages: Message[], end: number) {
    const entries: Entry[] = [];
    for (const message of messages) {
      appendUntil(entries, message.timestamp);
      entries.push(message);
    }
    appendUntil(entries, end);
    return entries;
  }
  const leading = interleave([], episodes[0]?.started_at ?? -Infinity);
  const sections = episodes.map((episode, i) => ({
    episode, entries: interleave(episode.turns, episodes[i + 1]?.started_at ?? -Infinity),
  }));
  return { leading, sections, tail: interleave(live, Infinity) };
}
