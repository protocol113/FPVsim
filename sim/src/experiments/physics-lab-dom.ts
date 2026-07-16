import type { NoteInterpretation } from './physics-lab';

interface StrategyView {
  strategyMode?: 'run-next-round' | 'collect-evidence-first';
  strategySummary: string;
  evidenceRequests?: Array<{ request: string; minimalProtocol: string; decisionImpact: string }>;
  developmentRecommendations?: Array<{ proposal: string }>;
}

function line(tag: 'b' | 'span' | 'em', text: string): HTMLElement {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}

export function strategyCard(strategy: StrategyView): HTMLDivElement {
  const card = document.createElement('div');
  card.className = 'lab-interpretation';
  card.append(
    line('b', strategy.strategyMode === 'collect-evidence-first'
      ? 'GPT-5.6 REQUESTED EVIDENCE' : 'GPT-5.6 STRATEGY READY'),
    line('span', strategy.strategySummary),
  );
  const request = strategy.evidenceRequests?.[0];
  if (request) {
    card.append(
      line('span', `NEXT INPUT · ${request.request}`),
      line('span', `MINIMUM RUN · ${request.minimalProtocol}`),
      line('span', `UNLOCKS · ${request.decisionImpact}`),
    );
  }
  const recommendation = strategy.developmentRecommendations?.[0];
  if (recommendation) card.append(line('span', `ENGINE IDEA · ${recommendation.proposal}`));
  return card;
}

export function interpretationCard(
  interpretation: NoteInterpretation,
  heading: string,
): HTMLDivElement {
  const card = document.createElement('div');
  card.className = 'lab-interpretation';
  card.append(line('b', heading), line('span', interpretation.summary));
  if (interpretation.observations.length) {
    const list = document.createElement('ul');
    for (const observation of interpretation.observations) {
      const item = document.createElement('li');
      item.textContent = observation;
      list.append(item);
    }
    card.append(list);
  }
  if (interpretation.followUp) card.append(line('em', interpretation.followUp));
  return card;
}

export function activityList(events: ReadonlyArray<{ at: string; message: string }>): HTMLDivElement {
  const container = document.createElement('div');
  container.className = 'lab-activity';
  container.append(line('b', 'RECENT ACTIVITY'));
  const list = document.createElement('ol');
  for (const event of events.slice(-6).reverse()) {
    const item = document.createElement('li');
    const time = new Date(event.at);
    const stamp = Number.isNaN(time.valueOf()) ? '' : `${time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · `;
    item.textContent = `${stamp}${event.message}`;
    list.append(item);
  }
  container.append(list);
  return container;
}
