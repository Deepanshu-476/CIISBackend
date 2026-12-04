const Task = require('../../HR-CDS/models/Task');
const User = require('../../models/User');
const { getEmployeePerformanceReport } = require('../../services/employeePerformanceReport');
const { buildDeterministicAiAnalysis } = require('../../services/ai/employeePerformanceNarrative');

const canViewTeamPerformance = ctx => Boolean(ctx?.permissions?.canViewAllAttendance || ctx?.permissions?.canAssignTeamTasks);
const canUsePerformanceTool = (ctx, args = {}) => {
  if (canViewTeamPerformance(ctx)) return true;
  const ownId = String(ctx?.user?._id || ctx?.userId || '');
  return Boolean(ownId && (!args.employeeId || String(args.employeeId) === ownId) && !args.employeeNameOrEmail);
};

const performanceTools = [
  {
    name: 'get_employee_performance',
    description: 'Returns evidence-based employee task performance for today, yesterday, week, month, sixMonths or a custom period, compared with the previous equivalent period. Uses the same company-scoped reporting data as Employee Details > Performance. Employees can request only themselves; HR/managers/admins can request permitted company employees.',
    parameters: {
      type: 'object',
      properties: {
        employeeNameOrEmail: { type: 'string', description: 'Name or email of the employee' },
        employeeId: { type: 'string', description: 'Employee ID. Employees may only use their own ID.' },
        period: { type: 'string', enum: ['today', 'yesterday', 'week', 'month', 'sixMonths', 'custom'], description: 'Report window. Default: month.' },
        fromDate: { type: 'string', description: 'Custom range start date YYYY-MM-DD.' },
        toDate: { type: 'string', description: 'Custom range end date YYYY-MM-DD.' }
      },
    },
    permissionCheck: canUsePerformanceTool,
    handler: async (args, ctx) => {
      const canTeam = canViewTeamPerformance(ctx);
      const report = await getEmployeePerformanceReport({
        req: { user: ctx.user, companyCode: ctx.companyCode },
        employeeId: canTeam ? args.employeeId : String(ctx.user?._id || ctx.userId),
        employeeNameOrEmail: canTeam ? args.employeeNameOrEmail : undefined,
        period: args.period || 'month',
        fromDate: args.fromDate,
        toDate: args.toDate,
      });
      // Strip personal employee identity; include taskSignals & pacing hints so AI analyzes title/description/time taken.
      const deterministicSummary = buildDeterministicAiAnalysis(report);
      return {
        period: report.period,
        timezone: report.timezone,
        current: report.current,
        previous: report.previous,
        comparison: report.comparison,
        coverage: report.coverage,
        evidence: report.insights,
        taskPacingHints: deterministicSummary.taskInsights || [],
      };
    }
  },

  {
    name: 'get_team_workload',
    description: 'Returns workload overview across team members (who has the most pending tasks, overdue tasks). GATED: Requires HR / Manager / Admin.',
    parameters: {
      type: 'object',
      properties: {
        department: { type: 'string', description: 'Optional department filter' }
      }
    },
    permissionCheck: (ctx) => ctx.permissions.canAssignTeamTasks,
    handler: async (args, ctx) => {
      const userQuery = {
        companyCode: ctx.companyCode,
        isActive: { $ne: false },
        companyRole: { $not: /^client$/i }
      };
      if (args.department) userQuery.department = args.department;

      const users = await User.find(userQuery).select('_id name email department').lean();
      const userIds = users.map(u => u._id);

      const activeTasks = await Task.find({
        companyCode: ctx.companyCode,
        assignedUsers: { $in: userIds },
        status: { $in: ['pending', 'in-progress', 'overdue'] }
      }).select('assignedUsers status dueDateTime').lean();

      const userWorkload = users.map(u => {
        const uIdStr = String(u._id);
        const myTasks = activeTasks.filter(t => (t.assignedUsers || []).some(id => String(id) === uIdStr));
        const overdue = myTasks.filter(t => t.status === 'overdue' || (t.dueDateTime && new Date(t.dueDateTime) < new Date())).length;
        return {
          name: u.name,
          email: u.email,
          activeTasksCount: myTasks.length,
          overdueTasksCount: overdue
        };
      });

      userWorkload.sort((a, b) => b.activeTasksCount - a.activeTasksCount);

      return {
        totalEmployees: users.length,
        workloadRankings: userWorkload
      };
    }
  }
];

module.exports = performanceTools;
