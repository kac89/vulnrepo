import { ReportComponent } from './report.component';

/**
 * These cover the page-slice bugs: every one of them reproduces only when
 * `selectedResult` (a page slice of the *filtered* set) diverges from
 * `report_vulns`. The component is built with Object.create so no DI is
 * needed — each method under test touches plain state plus collaborators
 * that are stubbed per-test.
 */
describe('ReportComponent — filtered/paginated issue list', () => {

  const vuln = (title: string, extra: any = {}) => ({
    title, severity: 'Medium', status: 1, cvss: '', tags: [], files: [], ...extra,
  });

  /** A component instance with no constructor/DI, wired to `vulns`. */
  function makeComponent(vulns: any[], filterQuery = '') {
    const c: any = Object.create(ReportComponent.prototype);
    c.decryptedReportDataChanged = { report_vulns: vulns };
    c.issueFilterQuery = filterQuery;
    c.selectedIssues = [];
    c.pok = 0;
    c.pageIndex = 0;
    c.pageSize = 20;
    c.paginator = { pageIndex: 0 };
    // Substring match over the title is enough to stand in for the filter DSL.
    c.issueFilterService = {
      filter: (list: any[], q: string) => ({
        result: q ? list.filter(v => v.title.includes(q)) : list,
        error: null,
      }),
    };
    c.sureYouWanttoLeave = jasmine.createSpy('sureYouWanttoLeave');
    c.doStats = jasmine.createSpy('doStats');
    c.deselectall = () => { c.selectedIssues = []; c.pok = 0; };
    return c;
  }

  /** Mirrors doStats()'s slice, so tests can assert what the user would see. */
  function page(c: any) {
    const filtered = c.getFilteredVulns();
    return filtered.slice(c.pageIndex * c.pageSize, c.pageIndex * c.pageSize + c.pageSize);
  }

  describe('drop()', () => {

    it('reorders the dragged issue itself when the list is paginated', () => {
      const vulns = Array.from({ length: 50 }, (_, i) => vuln('v' + i));
      const c = makeComponent(vulns);
      c.pageSize = 20;
      c.pageIndex = 1;                       // second page: v20..v39
      c.selectedResult = page(c);

      const moved = c.selectedResult[0];     // v20
      const target = c.selectedResult[3];    // v23
      c.drop({ previousIndex: 0, currentIndex: 3 });

      // Before the fix, indices 0 and 3 were applied to report_vulns, swapping
      // v0 and v3 — two issues that were not even on screen.
      expect(vulns[0].title).toBe('v0');
      expect(vulns[3].title).toBe('v3');
      expect(vulns.indexOf(moved)).toBe(23);
      expect(vulns.indexOf(target)).toBe(22);
      expect(c.selectedResult[3]).toBe(moved);
      expect(c.sureYouWanttoLeave).toHaveBeenCalled();
    });

    it('is a no-op when the item is dropped where it started', () => {
      const vulns = [vuln('a'), vuln('b')];
      const c = makeComponent(vulns);
      c.selectedResult = page(c);

      c.drop({ previousIndex: 1, currentIndex: 1 });

      expect(vulns.map(v => v.title)).toEqual(['a', 'b']);
      expect(c.sureYouWanttoLeave).not.toHaveBeenCalled();
    });

    it('does not touch report_vulns when an endpoint is stale', () => {
      const vulns = [vuln('a'), vuln('b')];
      const c = makeComponent(vulns);
      c.selectedResult = [vuln('ghost'), vulns[1]];   // slice out of sync

      c.drop({ previousIndex: 0, currentIndex: 1 });

      expect(vulns.map(v => v.title)).toEqual(['a', 'b']);
      expect(c.sureYouWanttoLeave).not.toHaveBeenCalled();
    });

    it('blocks reordering while a filter is active', () => {
      expect(makeComponent([], 'sql').issueReorderDisabled).toBe(true);
      expect(makeComponent([], '   ').issueReorderDisabled).toBe(false);
      expect(makeComponent([], '').issueReorderDisabled).toBe(false);
    });
  });

  describe('sortbycvss()', () => {

    it('sorts the whole report, not just the visible page', () => {
      const vulns = [vuln('low', { cvss: '2.0' }), vuln('crit', { cvss: '9.8' }), vuln('mid', { cvss: '5.5' })];
      const c = makeComponent(vulns);
      c.pageSize = 2;
      c.selectedResult = page(c);

      c.sortbycvss();

      // Mutated in place, so the KeyValueDiffers keep working.
      expect(c.decryptedReportDataChanged.report_vulns).toBe(vulns);
      expect(vulns.map(v => v.title)).toEqual(['crit', 'mid', 'low']);
      expect(c.doStats).toHaveBeenCalled();
      expect(c.sureYouWanttoLeave).toHaveBeenCalled();
    });

    it('keeps unscored issues last instead of NaN-poisoning the sort', () => {
      const vulns = [vuln('none'), vuln('high', { cvss: '7.1' }), vuln('undef', { cvss: undefined }), vuln('low', { cvss: '1.0' })];
      const c = makeComponent(vulns);
      c.selectedResult = page(c);

      c.sortbycvss();

      expect(vulns.map(v => v.title).slice(0, 2)).toEqual(['high', 'low']);
      expect(vulns.map(v => v.title).slice(2).sort()).toEqual(['none', 'undef']);
    });

    it('returns the reader to the first page and syncs the paginator', () => {
      const vulns = Array.from({ length: 30 }, (_, i) => vuln('v' + i, { cvss: String(i % 10) }));
      const c = makeComponent(vulns);
      c.pageIndex = 1;
      c.paginator.pageIndex = 1;
      c.selectedResult = page(c);

      c.sortbycvss();

      expect(c.pageIndex).toBe(0);
      expect(c.paginator.pageIndex).toBe(0);
    });

    it('does nothing to a report with a single issue', () => {
      const c = makeComponent([vuln('only')]);
      c.selectedResult = page(c);

      c.sortbycvss();

      expect(c.doStats).not.toHaveBeenCalled();
    });
  });

  describe('sortbyseverity()', () => {

    it('orders Critical→Info across the whole report', () => {
      const vulns = [vuln('i', { severity: 'Info' }), vuln('c', { severity: 'Critical' }),
                     vuln('l', { severity: 'Low' }), vuln('h', { severity: 'High' }),
                     vuln('m', { severity: 'Medium' })];
      const c = makeComponent(vulns);
      c.selectedResult = page(c);

      c.sortbyseverity();

      expect(vulns.map(v => v.title)).toEqual(['c', 'h', 'm', 'l', 'i']);
    });

    it('puts issues with an unknown severity last', () => {
      const vulns = [vuln('weird', { severity: 'Bogus' }), vuln('info', { severity: 'Info' }),
                     vuln('crit', { severity: 'Critical' })];
      const c = makeComponent(vulns);
      c.selectedResult = page(c);

      c.sortbyseverity();

      expect(vulns.map(v => v.title)).toEqual(['crit', 'info', 'weird']);
    });
  });

  describe('selectall() / selectBySeverity()', () => {

    it('selects only the filtered issues, not the whole report', () => {
      const vulns = [vuln('sql-injection'), vuln('xss-reflected'), vuln('sql-blind')];
      const c = makeComponent(vulns, 'sql');

      c.selectall();

      // The data-loss path: before the fix this selected all three, so
      // "Select all → Remove" wiped issues the filter was hiding.
      expect(c.selectedIssues.length).toBe(2);
      expect(c.selectedIssues.map((s: any) => s.data.title)).toEqual(['sql-injection', 'sql-blind']);
      expect(c.pok).toBe(1);
    });

    it('records each issue position in report_vulns, not in the filtered view', () => {
      const vulns = [vuln('xss'), vuln('sql-a'), vuln('csrf'), vuln('sql-b')];
      const c = makeComponent(vulns, 'sql');

      c.selectall();

      expect(c.selectedIssues.map((s: any) => s.index)).toEqual([1, 3]);
    });

    it('still selects the whole report when no filter is set', () => {
      const vulns = [vuln('a'), vuln('b'), vuln('c')];
      const c = makeComponent(vulns);

      c.selectall();

      expect(c.selectedIssues.length).toBe(3);
      expect(c.selectableIssueCount).toBe(3);
    });

    it('intersects severity with the active filter', () => {
      const vulns = [vuln('sql-a', { severity: 'High' }), vuln('sql-b', { severity: 'Low' }),
                     vuln('xss', { severity: 'High' })];
      const c = makeComponent(vulns, 'sql');

      c.selectBySeverity('High');

      expect(c.selectedIssues.map((s: any) => s.data.title)).toEqual(['sql-a']);
    });

    it('offers a severity only when the filtered view contains it', () => {
      const vulns = [vuln('sql-a', { severity: 'High' }), vuln('xss', { severity: 'Critical' })];
      const c = makeComponent(vulns, 'sql');

      expect(c.hasSeverityInReport('High')).toBe(true);
      expect(c.hasSeverityInReport('Critical')).toBe(false);
    });

    it('clears pok when the filter matches nothing', () => {
      const c = makeComponent([vuln('a')], 'nomatch');

      c.selectall();

      expect(c.selectedIssues).toEqual([]);
      expect(c.pok).toBe(0);
    });
  });

  describe('getData() page clamping', () => {

    it('pulls back to the last populated page when issues are deleted', () => {
      const vulns = Array.from({ length: 45 }, (_, i) => vuln('v' + i));
      const c = makeComponent(vulns);
      c.pageSize = 20;
      c.pageIndex = 2;                 // third page: v40..v44

      vulns.splice(20);                // user deletes everything past v19

      c.getData();

      // Before the fix pageIndex stayed at 2 and the list rendered empty.
      expect(c.pageIndex).toBe(0);
      expect(c.paginator.pageIndex).toBe(0);
      expect(c.selectedResult.length).toBe(20);
    });

    it('clamps to page 0 when every issue is gone', () => {
      const c = makeComponent([]);
      c.pageIndex = 3;

      c.getData();

      expect(c.pageIndex).toBe(0);
      expect(c.selectedResult).toEqual([]);
    });

    it('leaves a valid page index alone', () => {
      const vulns = Array.from({ length: 45 }, (_, i) => vuln('v' + i));
      const c = makeComponent(vulns);
      c.pageSize = 20;
      c.pageIndex = 1;

      c.getData();

      expect(c.pageIndex).toBe(1);
      expect(c.selectedResult[0].title).toBe('v20');
    });

    it('clamps when a filter shrinks the result set below the current page', () => {
      const vulns = Array.from({ length: 45 }, (_, i) => vuln('v' + i));
      const c = makeComponent(vulns);
      c.pageSize = 20;
      c.pageIndex = 2;
      c.issueFilterQuery = 'v4';       // v4, v40..v44 → 6 matches, one page

      c.getData();

      expect(c.pageIndex).toBe(0);
      expect(c.selectedResult.length).toBe(6);
    });
  });
});
