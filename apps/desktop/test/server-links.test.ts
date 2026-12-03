import { describe, expect, it } from 'vitest';
import { apiExplorerUrl, installHealthPageUrl, logsPageUrl, modelsPageUrl, queuePageUrl, webPageUrl } from '../src/shared/server-links';
import { isAllowedExternal, isAppPage } from '../src/main/shell';

describe('server web UI links', () => {
  it('points at the model library of the server origin', () => {
    expect(modelsPageUrl('https://strata.example.com')).toBe('https://strata.example.com/models');
    expect(modelsPageUrl('http://192.168.1.20:7700')).toBe('http://192.168.1.20:7700/models');
  });

  it('tolerates a trailing slash, /v1 and spaces', () => {
    expect(modelsPageUrl(' https://ai.example.com/ ')).toBe('https://ai.example.com/models');
    expect(modelsPageUrl('https://ai.example.com/v1')).toBe('https://ai.example.com/models');
    expect(modelsPageUrl('https://ai.example.com/v1/')).toBe('https://ai.example.com/models');
    expect(webPageUrl('https://ai.example.com', '/settings')).toBe('https://ai.example.com/settings');
  });

  it('points at the Health tab of the model library', () => {
    expect(installHealthPageUrl('https://ai.example.com/v1/')).toBe('https://ai.example.com/models?tab=health');
    expect(isAllowedExternal(installHealthPageUrl('http://127.0.0.1:8080'))).toBe(true);
  });

  it('points at the API explorer', () => {
    expect(apiExplorerUrl('https://ai.example.com/v1/')).toBe('https://ai.example.com/api-explorer');
    expect(isAllowedExternal(apiExplorerUrl('http://127.0.0.1:8080'))).toBe(true);
  });

  it('is a link the shell is allowed to open', () => {
    expect(isAllowedExternal(modelsPageUrl('https://ai.example.com'))).toBe(true);
    expect(isAllowedExternal(modelsPageUrl('http://127.0.0.1:8080'))).toBe(true);
  });

  it('points at the Logs page, which the shell may open', () => {
    expect(logsPageUrl('https://ai.example.com/v1/')).toBe('https://ai.example.com/logs');
    expect(isAllowedExternal(logsPageUrl('http://127.0.0.1:8080'))).toBe(true);
  });
});

describe('job queue link', () => {
  it('points at the admin queue page of the server origin', () => {
    expect(queuePageUrl('https://ai.example.com/v1/')).toBe('https://ai.example.com/queue');
    expect(isAllowedExternal(queuePageUrl('http://127.0.0.1:8080'))).toBe(true);
  });
});

describe('the app window only navigates to its own pages (SEC-34)', () => {
  it('refuses a relative link that would load another path of the app origin', () => {
    expect(isAppPage('moonpie-app://app/index.html')).toBe(true);
    expect(isAppPage('moonpie-app://app/index.html?x=1#y')).toBe(true);
    expect(isAppPage('moonpie-app://app/report.html')).toBe(false);
    expect(isAppPage('moonpie-app://app/')).toBe(false);
    expect(isAppPage('moonpie-app://evil/index.html')).toBe(false);
    expect(isAppPage('https://app/index.html')).toBe(false);
  });
});
