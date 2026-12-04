const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const DailyAiSummary = require('../models/DailyAiSummary');
const { getPerformanceReport } = require('../controllers/aiInsightsController');

test('employee performance reports read only the authenticated employee’s company and cache entry', async t => {
    const employeeId = new mongoose.Types.ObjectId();
    const companyId = new mongoose.Types.ObjectId();
    const cached = {
        date: '2026-12-02',
        model: 'test',
        metrics: { tasks: { totalAssigned: 5, completed: 4 } },
        summary: { headline: 'Four tasks completed' },
    };
    const lookup = t.mock.method(DailyAiSummary, 'findOne', filter => {
        assert.equal(String(filter.company), String(companyId));
        assert.equal(String(filter.user), String(employeeId));
        assert.equal(filter.kind, 'employee_performance');
        return { lean: async () => cached };
    });
    const response = {
        setHeader(name, value) {
            assert.equal(name, 'Cache-Control');
            assert.equal(value, 'private, no-store');
        },
        status(code) {
            assert.equal(code, 200);
            return this;
        },
        json(value) {
            assert.equal(value.cached, true);
            assert.equal(value.insight.headline, cached.summary.headline);
            assert.deepEqual(value.metrics, cached.metrics);
        },
    };
    await getPerformanceReport({
        user: { _id: employeeId, company: companyId, companyCode: 'test-company' },
        query: { employeeId: String(new mongoose.Types.ObjectId()), companyId: String(new mongoose.Types.ObjectId()) },
    }, response);
    assert.equal(lookup.mock.callCount(), 1);
});
