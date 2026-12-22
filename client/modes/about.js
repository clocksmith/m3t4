// The arena's story, tuning method, and inspirations; gameplay instructions remain at /rules.
import { escapeHtml } from '../ui/html.js';
import { pageHeaderHtml } from '../ui/shell.js';

const paragraphs = [
  'In 2038, humanity failed to raise capital. The world didn’t burn; it compiled. The growth engines kept running after their operators disappeared. Electricity still reaches the racks. The debt clock still runs.',
  'The machine preserves the last executive class as rival combat policies. They fight through datacenters, boardrooms, and demo days. Kills create proof. Carry it to a live demand node and deliver it before someone takes it from you.',
  'You are the tuner. Pilot a fighter yourself or shape a policy and watch it compete. The machine calls that survival. You call it service.',
];

export function mount(root, { setStatus }) {
  setStatus('about');
  root.innerHTML = `<div class="page rules-page about-page">
    ${pageHeaderHtml({ title: 'About' })}
    <section class="rules-about-copy" aria-labelledby="story">
      <h2 id="story">Story</h2>
      ${paragraphs.map(text => `<p>${escapeHtml(text)}</p>`).join('')}
    </section>
    <section class="rules-about-copy" aria-labelledby="fighter-training">
      <h2 id="fighter-training">Fighter tuning</h2>
      <p>Genetic algorithms evolve fighter policies through simulated matches, varying aggression, spacing, and commitment across opponents and arenas.</p>
      <p>Pareto selection retains different strengths and trade-offs. Finalists fight head-to-head to shape a diverse roster. The policies remain fixed during play.</p>
    </section>
    <section class="rules-about-copy" aria-labelledby="inspirations">
      <h2 id="inspirations">Inspirations</h2>
      <p>Foiled!, Killer Queen, and SNES-era games inspire the design: depth through constraints. DSPy's GEPA is a related approach to evolution and Pareto selection, applied to prompts rather than fighter policies.</p>
    </section>
  </div>`;
}

export function unmount() {}
