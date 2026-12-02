const { test } = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
const path = require('path');
const dotenv = require('dotenv');
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const ApiKey = require('../models/ApiKey');
const User = require('../models/User');
const Task = require('../HR-CDS/models/Task');
const Client = require('../HR-CDS/models/Client');
const ClientPlan = require('../HR-CDS/models/ClientPlan');
const { authenticateMcpKey } = require('../mcp/auth');
const { getAvailableTools, executeTool } = require('../mcp/tools');

test('CIIS MCP Server Architecture, Security & Tool Gating Tests', async (t) => {
  await mongoose.connect(process.env.MONGO_URI);

  // 1. ApiKey model tests
  await t.test('ApiKey.generateKey creates valid ciis_live_ prefix and matching hash', () => {
    const { fullKey, keyPrefix, keyHash } = ApiKey.generateKey();
    assert.ok(fullKey.startsWith('ciis_live_'));
    assert.strictEqual(keyPrefix, fullKey.slice(0, 14));
    assert.strictEqual(ApiKey.hashKey(fullKey), keyHash);
  });

  // Fetch or setup a test company and users
  const adminUser = await User.findOne({
    $or: [
      { companyRole: /owner/i },
      { isOwner: true },
      { role: /owner|admin/i }
    ]
  }).lean();

  const regularEmployee = await User.findOne({
    companyCode: adminUser?.companyCode || 'TECH334753',
    $or: [
      { companyRole: /employee/i },
      { role: /employee/i },
      { companyRole: { $exists: false } }
    ],
    _id: { $ne: adminUser?._id }
  }).lean();

  assert.ok(adminUser, 'Admin/Owner user should exist in DB');
  assert.ok(regularEmployee, 'Regular employee user should exist in DB');

  // 2. Auth context for Admin/Owner
  const adminKeyGen = ApiKey.generateKey();
  const adminKeyDoc = await ApiKey.create({
    name: 'Admin Test Key',
    keyPrefix: adminKeyGen.keyPrefix,
    keyHash: adminKeyGen.keyHash,
    user: adminUser._id,
    company: adminUser.company,
    companyCode: adminUser.companyCode,
    role: 'owner',
    isActive: true
  });

  const adminAuth = await authenticateMcpKey(adminKeyGen.fullKey);
  assert.strictEqual(adminAuth.companyCode, adminUser.companyCode);
  assert.strictEqual(adminAuth.permissions.isOwner, true);
  assert.strictEqual(adminAuth.permissions.canCreateClientPlans, true);
  assert.strictEqual(adminAuth.permissions.canViewAllAttendance, true);

  // 3. Auth context for Regular Employee
  const empKeyGen = ApiKey.generateKey();
  const empKeyDoc = await ApiKey.create({
    name: 'Employee Test Key',
    keyPrefix: empKeyGen.keyPrefix,
    keyHash: empKeyGen.keyHash,
    user: regularEmployee._id,
    company: regularEmployee.company,
    companyCode: regularEmployee.companyCode,
    role: 'employee',
    isActive: true
  });

  const empAuth = await authenticateMcpKey(empKeyGen.fullKey);
  assert.strictEqual(empAuth.companyCode, regularEmployee.companyCode);
  assert.strictEqual(empAuth.permissions.isOwner, false);
  assert.strictEqual(empAuth.permissions.isAdmin, false);
  assert.strictEqual(empAuth.permissions.canCreateClientPlans, false);
  assert.strictEqual(empAuth.permissions.canViewAllAttendance, false);

  // 4. Dynamic Tool Gating (What ChatGPT sees)
  await t.test('Dynamic Tool Gating: Regular employee only sees permitted tools', () => {
    const empTools = getAvailableTools(empAuth);
    const empToolNames = empTools.map(t => t.name);

    // Employee tools must be present
    assert.ok(empToolNames.includes('create_personal_task'));
    assert.ok(empToolNames.includes('list_tasks'));
    assert.ok(empToolNames.includes('update_task_status'));
    assert.ok(empToolNames.includes('get_my_attendance'));

    // Admin-only tools must be COMPLETELY HIDDEN
    assert.strictEqual(empToolNames.includes('create_client_plan'), false, 'create_client_plan should be hidden from employee');
    assert.strictEqual(empToolNames.includes('get_attendance_summary'), false, 'get_attendance_summary should be hidden from employee');
    assert.strictEqual(empToolNames.includes('get_employee_attendance'), false, 'get_employee_attendance should be hidden from employee');
  });

  await t.test('Dynamic Tool Gating: Admin/Owner sees full toolset', () => {
    const adminTools = getAvailableTools(adminAuth);
    const adminToolNames = adminTools.map(t => t.name);

    assert.ok(adminToolNames.includes('create_personal_task'));
    assert.ok(adminToolNames.includes('assign_task'));
    assert.ok(adminToolNames.includes('create_client_plan'));
    assert.ok(adminToolNames.includes('get_attendance_summary'));
    assert.ok(adminToolNames.includes('get_employee_performance'));
    assert.ok(adminToolNames.includes('export_portal_report'));
  });

  // 5. Security Guard: Employee attempting to call admin tool throws Permission Denied
  await t.test('Security Guard: Employee calling create_client_plan is blocked with 403', async () => {
    await assert.rejects(
      async () => {
        await executeTool('create_client_plan', { name: 'Hack Plan', price: 999 }, empAuth);
      },
      (err) => {
        assert.ok(err.message.includes('Permission Denied'));
        return true;
      }
    );
  });

  await t.test('Security Guard: Employee calling get_attendance_summary is blocked with 403', async () => {
    await assert.rejects(
      async () => {
        await executeTool('get_attendance_summary', { date: 'today' }, empAuth);
      },
      (err) => {
        assert.ok(err.message.includes('Permission Denied'));
        return true;
      }
    );
  });

  // 6. Tool Execution: Preview Card Workflow & Task Creation
  await t.test('Execution: Calling create_personal_task without confirmed returns Preview Card with 3 options', async () => {
    const previewRes = await executeTool('create_personal_task', {
      title: 'MCP Unit Test Personal Task Preview',
      description: 'Testing preview card confirmation flow',
      priority: 'High'
    }, empAuth);

    assert.strictEqual(previewRes.requiresConfirmation, true);
    assert.ok(previewRes.previewCard.includes('CIIS TASK PREVIEW CARD (Confirmation Required)'));
    assert.ok(previewRes.previewCard.includes('1️⃣ Create / Confirm'));
    assert.ok(previewRes.previewCard.includes('2️⃣ Edit'));
    assert.ok(previewRes.previewCard.includes('3️⃣ Cancel'));
    assert.deepStrictEqual(previewRes.options, ['Create / Confirm', 'Edit', 'Cancel']);

    // Ensure no task was inserted in DB
    const count = await Task.countDocuments({ title: 'MCP Unit Test Personal Task Preview' });
    assert.strictEqual(count, 0, 'Task should NOT be saved in DB before confirmation');
  });

  await t.test('Execution: Calling create_personal_task with confirmed: true creates task in DB', async () => {
    const res = await executeTool('create_personal_task', {
      title: 'MCP Unit Test Personal Task Confirmed',
      description: 'Testing confirmed task creation',
      priority: 'High',
      confirmed: true
    }, empAuth);

    assert.strictEqual(res.success, true);
    assert.strictEqual(res.task.title, 'MCP Unit Test Personal Task Confirmed');
    assert.strictEqual(res.task.priority.toLowerCase(), 'high');

    // Clean up
    await Task.deleteOne({ _id: res.task.id });
  });

  await t.test('Execution: Calling assign_task without confirmed returns Preview Card with 3 options', async () => {
    const assignPreview = await executeTool('assign_task', {
      title: 'MCP Unit Test Assigned Task Preview',
      assigneeNameOrEmail: regularEmployee.email,
      description: 'Review document before 6 PM',
      priority: 'High'
    }, adminAuth);

    assert.strictEqual(assignPreview.requiresConfirmation, true);
    assert.ok(assignPreview.previewCard.includes('CIIS TASK PREVIEW CARD (Confirmation Required)'));
    assert.ok(assignPreview.previewCard.includes('Assigned Task'));
    assert.ok(assignPreview.previewCard.includes(regularEmployee.name));
    assert.deepStrictEqual(assignPreview.options, ['Create / Confirm', 'Edit', 'Cancel']);

    // Ensure no task was inserted in DB
    const count = await Task.countDocuments({ title: 'MCP Unit Test Assigned Task Preview' });
    assert.strictEqual(count, 0, 'Assigned task should NOT be saved in DB before confirmation');
  });

  // 7. Tool Execution: Admin views attendance summary
  await t.test('Execution: Admin can fetch attendance summary', async () => {
    const res = await executeTool('get_attendance_summary', { date: 'today' }, adminAuth);
    assert.ok(res.summary);
    assert.strictEqual(typeof res.summary.total, 'number');
    assert.strictEqual(typeof res.summary.present, 'number');
    assert.strictEqual(typeof res.summary.absent, 'number');
  });

  // 8. Tool Execution: Admin generates export link
  await t.test('Execution: Admin can generate export download links', async () => {
    const res = await executeTool('export_portal_report', {
      reportType: 'attendance',
      format: 'pdf',
      timeframe: 'today'
    }, adminAuth);

    assert.strictEqual(res.success, true);
    assert.ok(res.downloadUrl.includes('/api/export-reports/attendance'));
    assert.ok(res.downloadUrl.includes('format=pdf'));
  });

  // 9. Team Directory Tool & Strict Company/Role Isolation
  await t.test('Execution & Security: list_team_members works for Admin (own company only) and blocks regular employee', async () => {
    const adminRes = await executeTool('list_team_members', { limit: 20 }, adminAuth);
    assert.strictEqual(adminRes.companyCode, adminAuth.companyCode);
    assert.ok(Array.isArray(adminRes.members) && adminRes.members.length > 0);
    adminRes.members.forEach(m => {
      assert.ok(m.name);
      assert.strictEqual(m.password, undefined);
    });

    await assert.rejects(
      () => executeTool('list_team_members', {}, empAuth),
      /Permission Denied/i
    );
  });

  // 10. Strict Employee Isolation on Reports & JobRole Escalation Prevention
  await t.test('Security Guard: Employee cannot export company project/client reports or escalate via jobRole', async () => {
    await assert.rejects(
      () => executeTool('export_portal_report', { reportType: 'projects_master' }, empAuth),
      /Permission Denied/i
    );
    await assert.rejects(
      () => executeTool('export_portal_report', { reportType: 'client_tasks' }, empAuth),
      /Permission Denied/i
    );

    const { buildMcpAuthContext } = require('../mcp/auth');
    const empWithManagerTitle = buildMcpAuthContext({
      user: {
        _id: 'emp-title-1',
        name: 'Sales Rep',
        companyRole: 'employee',
        jobRole: 'Sales Manager',
        companyCode: 'TECH334753'
      },
      companyCode: 'TECH334753'
    });
    assert.strictEqual(empWithManagerTitle.permissions.isManager, false);
    assert.strictEqual(empWithManagerTitle.permissions.canAssignTeamTasks, false);
    assert.strictEqual(empWithManagerTitle.permissions.isAdmin, false);

    assert.throws(
      () => buildMcpAuthContext({
        user: { _id: 'client-1', companyRole: 'client', companyCode: 'TECH334753' },
        companyCode: 'TECH334753'
      }),
      /Client accounts cannot access internal/i
    );
  });

  // 11. Client Service Task Creation & Normalized Status Filtering
  await t.test('Execution: create_client_service_task saves valid lowercase status and list_client_tasks queries it cleanly', async () => {
    const Client = require('../HR-CDS/models/Client');
    const ClientTask = require('../HR-CDS/models/ClientTask');

    const tempClient = await Client.create({
      client: '__MCP_Temp_Client__',
      company: '__MCP_Temp_Co__',
      city: 'Delhi',
      companyCode: adminAuth.companyCode,
      projectManager: [adminAuth.user?.name || 'Admin'],
      services: ['Web Development'],
      status: 'Active'
    });

    try {
      const previewRes = await executeTool('create_client_service_task', {
        clientNameOrId: tempClient._id.toString(),
        serviceName: 'web development',
        title: 'MCP Client Testing Task',
        priority: 'Medium',
        dueDate: '2026-12-03'
      }, adminAuth);
      assert.strictEqual(previewRes.requiresConfirmation, true);

      const createRes = await executeTool('create_client_service_task', {
        clientNameOrId: tempClient._id.toString(),
        serviceName: 'web development',
        title: 'MCP Client Testing Task',
        priority: 'Medium',
        dueDate: '2026-12-03',
        confirmed: true
      }, adminAuth);

      assert.strictEqual(createRes.success, true);
      assert.strictEqual(createRes.task.title, 'MCP Client Testing Task');
      assert.strictEqual(createRes.task.service, 'Web Development');
      assert.strictEqual(createRes.task.status, 'pending');

      const listed = await executeTool('list_client_tasks', {
        clientNameOrId: tempClient._id.toString(),
        status: 'Pending'
      }, adminAuth);
      assert.strictEqual(listed.total, 1);
      assert.strictEqual(listed.tasks[0].title, 'MCP Client Testing Task');
    } finally {
      await ClientTask.deleteMany({ clientId: tempClient._id });
      await Client.deleteOne({ _id: tempClient._id });
    }
  });

  // 12. update_task Reminder, Repeat Schedule (DD-MM-YYYY) & Checkpoints
  await t.test('Execution: update_task updates reminderSettings, repeatPattern/repeatDays/repeatEndDate, and checkpoints', async () => {
    const created = await executeTool('create_personal_task', {
      title: '__MCP_Update_Reminder_Repeat__',
      confirmed: true
    }, empAuth);

    try {
      const updated = await executeTool('update_task', {
        taskId: created.task.id.toString(),
        reminder: 'every 30 min',
        repeatPattern: 'weekly',
        repeatDays: ['monday', 'tuesday'],
        repeatEndDate: '2-12-2026',
        checkpoints: ['Step 1', 'Step 2']
      }, empAuth);

      assert.strictEqual(updated.success, true);
      assert.strictEqual(updated.task.reminderEnabled, true);
      assert.strictEqual(updated.task.reminderSettings.repeatIntervalMinutes, 30);
      assert.strictEqual(updated.task.isRecurring, true);
      assert.strictEqual(updated.task.repeatPattern, 'weekly');
      assert.strictEqual(updated.task.repeatDays.length, 2);
      assert.strictEqual(updated.task.checkpointsCount, 2);
      const endDt = new Date(updated.task.repeatEndDate);
      assert.strictEqual(endDt.getFullYear(), 2026);
      assert.strictEqual(endDt.getMonth(), 11); // December (0-indexed)
      assert.strictEqual(endDt.getDate(), 2);
    } finally {
      await Task.deleteOne({ _id: created.task.id });
    }
  });

  // 13. Regular Employee Sees & Works ONLY on Clients Where They Are Added as Member
  await t.test('Execution & Security: Employee sees assigned member clients only and cannot access unassigned clients', async () => {
    const Client = require('../HR-CDS/models/Client');
    const ClientTask = require('../HR-CDS/models/ClientTask');

    const memberClient = await Client.create({
      client: '__MCP_Emp_Member_Client__',
      company: '__MCP_Emp_Co__',
      city: 'Delhi',
      companyCode: empAuth.companyCode,
      projectManager: [regularEmployee.email || regularEmployee.name],
      services: ['SEO'],
      email: 'secret-client@example.com',
      phone: '9999999999',
      status: 'Active'
    });

    const otherClient = await Client.create({
      client: '__MCP_Unassigned_Client__',
      company: '__MCP_Other_Co__',
      city: 'Mumbai',
      companyCode: empAuth.companyCode,
      projectManager: ['__Someone_Else_Manager__'],
      services: ['Design'],
      status: 'Active'
    });

    try {
      const empOverview = await executeTool('list_clients_overview', { search: '__MCP_' }, empAuth);
      const returnedIds = empOverview.clients.map(c => String(c.id));
      assert.ok(returnedIds.includes(String(memberClient._id)), 'Assigned member client must be visible to employee');
      assert.strictEqual(returnedIds.includes(String(otherClient._id)), false, 'Unassigned client must remain hidden from employee');

      const memberEntry = empOverview.clients.find(c => String(c.id) === String(memberClient._id));
      assert.strictEqual(memberEntry.email, undefined, 'Employee overview must omit private client email');
      assert.strictEqual(memberEntry.phone, undefined, 'Employee overview must omit private client phone');
      assert.deepStrictEqual(memberEntry.services, ['SEO']);

      // Unassigned client access must throw Permission Denied
      await assert.rejects(
        () => executeTool('list_client_tasks', { clientNameOrId: otherClient._id.toString() }, empAuth),
        /Permission Denied/i
      );
      await assert.rejects(
        () => executeTool('create_client_service_task', {
          clientNameOrId: otherClient._id.toString(),
          serviceName: 'Design',
          title: 'Unauthorized Task',
          confirmed: true
        }, empAuth),
        /Permission Denied/i
      );

      // Trying to assign a task on assigned client to someone else must fail for regular employee
      await assert.rejects(
        () => executeTool('create_client_service_task', {
          clientNameOrId: memberClient._id.toString(),
          serviceName: 'SEO',
          title: 'Self Only Violation',
          assigneeNameOrEmail: adminUser.email,
          confirmed: true
        }, empAuth),
        /Permission Denied/i
      );

      // Creating task for self on assigned member client succeeds
      const createdTask = await executeTool('create_client_service_task', {
        clientNameOrId: memberClient._id.toString(),
        serviceName: 'SEO',
        title: '__MCP_Emp_Client_Task__',
        confirmed: true
      }, empAuth);
      assert.strictEqual(createdTask.success, true);
      assert.strictEqual(createdTask.task.client, '__MCP_Emp_Member_Client__');

      const listed = await executeTool('list_client_tasks', { clientNameOrId: memberClient._id.toString() }, empAuth);
      assert.strictEqual(listed.total, 1);
      assert.strictEqual(listed.tasks[0].title, '__MCP_Emp_Client_Task__');
    } finally {
      await ClientTask.deleteMany({ clientId: { $in: [memberClient._id, otherClient._id] } });
      await Client.deleteMany({ _id: { $in: [memberClient._id, otherClient._id] } });
    }
  });

  // Cleanup test API keys
  await ApiKey.deleteMany({ _id: { $in: [adminKeyDoc._id, empKeyDoc._id] } });
  await mongoose.disconnect();
});
