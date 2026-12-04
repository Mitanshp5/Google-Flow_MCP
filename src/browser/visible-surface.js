// Collect only rendered controls on the current page. Project names and URLs
// come from the same card so a renamed or similarly titled project stays bound.
export async function readVisibleSurface(page) {
  if (typeof page.evaluate !== 'function') return null;
  return page.evaluate(() => {
    if (location.origin !== 'https://flow.google.com') return null;
    const visible = (el) => el && el.getClientRects().length > 0
      && getComputedStyle(el).visibility === 'visible' && !el.closest('[inert], [aria-hidden="true"]');
    const dialogs = [...document.querySelectorAll(
      'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], mat-dialog-container, .cdk-overlay-pane, flow-changelog-dialog'
    )].filter(visible);
    for (const dialog of dialogs.reverse()) {
      const changelog = /view all changelogs/i.test(dialog.innerText);
      if (!changelog && !dialog.matches('dialog[open], [role="alertdialog"], [aria-modal="true"], mat-dialog-container')) continue;
      const heading = dialog.querySelector('h1,h2,h3,[role="heading"]')?.innerText;
      const label = changelog ? 'Flow changelog' : dialog.getAttribute('aria-label') || heading || 'Flow dialog';
      return {
        kind: 'dialog', name: label.slice(0, 160),
        nextAction: changelog ? 'Advance the changelog with the next arrow, then select Get started and check status again.'
          : 'Review the visible dialog in Flow, then check status again.',
      };
    }
    const picker = document.querySelector('flow-projects-page');
    if (location.pathname !== '/' || !visible(picker) || !visible(picker.querySelector('button.new-project-button'))) return null;
    const projects = [];
    for (const card of picker.querySelectorAll('flow-project-card')) {
      const link = card.querySelector('a[href]');
      if (!visible(link)) continue;
      const target = new URL(link.href);
      if (target.origin !== location.origin || !/^\/project\/[a-z0-9_-]+\/?$/i.test(target.pathname)) continue;
      projects.push({ name: card.querySelector('.project-title-text')?.innerText.trim() || null, url: target.origin + target.pathname });
    }
    const nextAction = projects.length
      ? 'Open an existing project from the picker using its observed URL.'
      : 'Check status again after the project cards load, or use New project to start one.';
    return { kind: 'project_picker', projects, nextAction };
  }).catch(() => null);
}
