const Client = require('../../HR-CDS/models/Client');
const ClientTask = require('../../HR-CDS/models/ClientTask');
const ClientPlan = require('../../HR-CDS/models/ClientPlan');
const User = require('../../models/User');
const { resolveMember, collectClientManagerValues } = require('../../HR-CDS/utils/clientChatService');

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Returns null for Admins/Managers (full company client access), or a Set of
 * string client IDs that a regular employee is explicitly assigned to via
 * client projectManager/assignedTo/accountManager fields or assigned ClientTasks.
 */
async function getAccessibleClientIdSet(ctx) {
  if (ctx?.permissions?.canManageClients || ctx?.permissions?.canManageClientServices) {
    return null;
  }

  const companyClients = await Client.find({
    companyCode: ctx.companyCode,
    status: { $ne: 'Inactive' }
  })
    .select('_id userId client company projectManager projectManagers assignedTo accountManager department team status')
    .lean();

  if (!companyClients.length) return new Set();

  const companyUsers = await User.find({ companyCode: ctx.companyCode })
    .select('_id name email companyRole role jobRoleName employeeType department departmentName team isActive')
    .lean();

  const uid = String(ctx.user._id);
  const nameParts = String(ctx.user.name || '').trim().split(/\s+/).filter(p => p.length >= 3);
  const aliasValues = [uid, ctx.user.email, ctx.user.name, ...nameParts].filter(Boolean);
  const aliasRegexes = aliasValues.map(v => new RegExp(`^\\s*${escapeRegex(v)}`, 'i'));

  const assignedTasks = await ClientTask.find({
    clientId: { $in: companyClients.map(c => c._id) },
    $or: [
      { assigneeId: ctx.user._id },
      ...(aliasRegexes.length > 0 ? [{ assignee: { $in: aliasRegexes } }] : [])
    ]
  }).select('clientId').lean();

  const taskClientIds = new Set(assignedTasks.map(t => String(t.clientId)));
  const allowedIds = new Set();

  for (const clientDoc of companyClients) {
    const cid = String(clientDoc._id);
    if (taskClientIds.has(cid)) {
      allowedIds.add(cid);
      continue;
    }
    const managerValues = collectClientManagerValues(clientDoc);
    const isAssignedMember = managerValues.some(val => {
      const resolvedId = resolveMember(val, companyUsers, clientDoc, { logUnmatched: false });
      return resolvedId && String(resolvedId) === uid;
    });
    if (isAssignedMember) {
      allowedIds.add(cid);
    }
  }

  return allowedIds;
}

function normalizeClientTaskStatus(statusValue) {
  const raw = String(statusValue || 'pending').trim().toLowerCase();
  if (raw === 'in progress' || raw === 'in-progress' || raw === 'in_progress') return 'in-progress';
  if (raw === 'on hold' || raw === 'onhold' || raw === 'on-hold') return 'onhold';
  if (raw === 'completed' || raw === 'done') return 'completed';
  if (raw === 'overdue') return 'overdue';
  if (raw === 'reopen' || raw === 're-open') return 'reopen';
  return 'pending';
}

async function findClientByNameOrId(companyCode, clientNameOrId) {
  const clean = String(clientNameOrId || '').trim();
  const isObjId = /^[0-9a-fA-F]{24}$/.test(clean);
  const regex = new RegExp(escapeRegex(clean), 'i');
  return Client.findOne({
    companyCode,
    $or: [
      ...(isObjId ? [{ _id: clean }] : []),
      { client: { $regex: regex } },
      { company: { $regex: regex } }
    ]
  });
}

function renderEntityPreviewCard(headerTitle, rows) {
  const lines = [
    '┌────────────────────────────────────────────────────────┐',
    `│ 📋 ${headerTitle.padEnd(51, ' ')} │`,
    '├────────────────────────────────────────────────────────┤',
    ...rows.filter(Boolean).map(([k, v]) => `│ • ${(k + ':').padEnd(14, ' ')} ${v}`),
    '└────────────────────────────────────────────────────────┘',
    '',
    '⚠️ Ye abhi save nahi hua hai. Kripya neeche diye gaye 3 vikalpon me se chunein:',
    '1️⃣ Create / Confirm (Save karne ke liye "Create" ya "Confirm" bolein)',
    '2️⃣ Edit (Kisi bhi detail ko badalne ke liye bolein)',
    '3️⃣ Cancel (Cancel karne ke liye "Cancel" bolein)'
  ];
  return lines.join('\n');
}

const clientTools = [
  {
    name: 'create_client',
    description: 'Creates / adds a new Client in the CIIS database with company details, city, contact info, project manager(s), services, and optional client subscription plan. IMPORTANT: First call with confirmed: false (or omitted) to display the Preview Card with 3 options (Create / Confirm, Edit, Cancel). Only pass confirmed: true after user explicitly confirms.',
    parameters: {
      type: 'object',
      properties: {
        client: { type: 'string', description: 'Client contact person / primary name (required)' },
        company: { type: 'string', description: 'Client company / brand name (required)' },
        city: { type: 'string', description: 'City (required, e.g. Delhi, Mumbai, Chandigarh)' },
        projectManagers: { type: 'array', items: { type: 'string' }, description: 'Array of project manager names (defaults to authenticated user if omitted)' },
        email: { type: 'string', description: 'Client email address' },
        phone: { type: 'string', description: 'Client phone number' },
        industry: { type: 'string', description: 'Industry (e.g. IT, Healthcare, Retail)' },
        gst: { type: 'string', description: 'GST number' },
        pan: { type: 'string', description: 'PAN number' },
        website: { type: 'string', description: 'Client website URL' },
        state: { type: 'string', description: 'State' },
        country: { type: 'string', description: 'Country' },
        pincode: { type: 'string', description: 'Pincode / ZIP' },
        address: { type: 'string', description: 'Street address' },
        description: { type: 'string', description: 'Client description' },
        notes: { type: 'string', description: 'Additional notes' },
        services: { type: 'array', items: { type: 'string' }, description: 'List of services (e.g. ["SEO", "Web Development"])' },
        clientPlanNameOrId: { type: 'string', description: 'Optional Client Plan name or ID to attach to this client' },
        subscriptionStartDate: { type: 'string', description: 'Optional subscription start date (YYYY-MM-DD)' },
        status: { type: 'string', enum: ['Active', 'On Hold', 'Inactive'], default: 'Active' },
        confirmed: { type: 'boolean', default: false, description: 'Set to true ONLY after user confirms the Preview Card.' }
      },
      required: ['client', 'company', 'city']
    },
    permissionCheck: (ctx) => ctx.permissions.canManageClients,
    handler: async (args, ctx) => {
      if (!ctx.permissions.canManageClients) {
        throw new Error('Permission denied: Your role does not have permission to add clients.');
      }

      const {
        client,
        company,
        city,
        projectManagers = [],
        email = '',
        phone = '',
        industry = '',
        gst = '',
        pan = '',
        website = '',
        state = '',
        country = '',
        pincode = '',
        address = '',
        description = '',
        notes = '',
        services = [],
        clientPlanNameOrId,
        subscriptionStartDate,
        status = 'Active',
        confirmed = false
      } = args;

      const resolvedManagers = Array.isArray(projectManagers) && projectManagers.filter(Boolean).length > 0
        ? projectManagers.map(m => String(m).trim()).filter(Boolean)
        : [ctx.user?.name || ctx.user?.email || 'Admin'];

      let matchedPlan = null;
      if (clientPlanNameOrId) {
        matchedPlan = await ClientPlan.findOne({
          companyCode: ctx.companyCode,
          $or: [
            { _id: String(clientPlanNameOrId).match(/^[0-9a-fA-F]{24}$/) ? clientPlanNameOrId : null },
            { name: { $regex: new RegExp(String(clientPlanNameOrId).trim(), 'i') } }
          ].filter(Boolean)
        }).lean();
      }

      const finalServices = Array.isArray(services) && services.length > 0
        ? services.map(s => String(s).trim()).filter(Boolean)
        : (matchedPlan && Array.isArray(matchedPlan.services) ? matchedPlan.services.map(s => s.service).filter(Boolean) : []);

      if (confirmed !== true) {
        const previewCard = renderEntityPreviewCard('CIIS CLIENT PREVIEW CARD (Confirm)', [
          ['Client Name', client],
          ['Company', company],
          ['City', city],
          ['Managers', resolvedManagers.join(', ')],
          email ? ['Email', email] : null,
          phone ? ['Phone', phone] : null,
          industry ? ['Industry', industry] : null,
          matchedPlan ? ['Plan', `${matchedPlan.name} (₹${matchedPlan.price || 0})`] : null,
          ['Services', finalServices.length > 0 ? finalServices.join(', ') : 'None'],
          ['Status', status]
        ]);

        return {
          requiresConfirmation: true,
          message: 'Client preview generated. Present this Preview Card to the user with 3 options (1. Create / Confirm, 2. Edit, 3. Cancel).',
          previewCard,
          options: ['Create / Confirm', 'Edit', 'Cancel'],
          clientData: { ...args, confirmed: true }
        };
      }

      const subscription = [];
      if (matchedPlan) {
        const start = subscriptionStartDate ? new Date(subscriptionStartDate) : new Date();
        const end = new Date(start);
        end.setMonth(end.getMonth() + (Number(matchedPlan.months) || 1));
        subscription.push({
          subscriptionNo: 1,
          planId: matchedPlan._id,
          planName: matchedPlan.name,
          servicesSnapshot: matchedPlan.services || [],
          startDate: start,
          endDate: end,
          status: 'Active'
        });
      }

      const created = await Client.create({
        client: client.trim(),
        company: company.trim(),
        city: city.trim(),
        companyCode: ctx.companyCode,
        projectManager: resolvedManagers,
        services: finalServices,
        activeClientPlan: matchedPlan ? matchedPlan._id : null,
        subscription,
        status,
        email: email.trim() || undefined,
        phone: phone.trim() || undefined,
        industry: industry.trim(),
        gst: gst.trim().toUpperCase(),
        pan: pan.trim().toUpperCase(),
        website: website.trim(),
        state: state.trim(),
        country: country.trim(),
        pincode: pincode.trim(),
        address: address.trim(),
        description: description.trim(),
        notes: notes.trim() || undefined
      });

      return {
        success: true,
        message: `Client '${created.client}' (${created.company}) added successfully.`,
        client: {
          id: created._id,
          client: created.client,
          company: created.company,
          city: created.city,
          projectManagers: created.projectManager,
          services: created.services,
          plan: matchedPlan ? matchedPlan.name : null,
          status: created.status
        }
      };
    }
  },

  {
    name: 'create_client_service_task',
    description: 'Creates a task under a specific Client and Service (e.g., SEO, Web Development, Social Media). IMPORTANT: First call with confirmed: false (or omitted) to show the Preview Card with 3 options (Create, Edit, Cancel).',
    parameters: {
      type: 'object',
      properties: {
        clientNameOrId: { type: 'string', description: 'Client name or MongoDB ID' },
        serviceName: { type: 'string', description: 'Name of the service (e.g. SEO, Content, Design)' },
        title: { type: 'string', description: 'Task title' },
        description: { type: 'string', description: 'Task description' },
        dueDate: { type: 'string', description: 'Due date in YYYY-MM-DD format' },
        priority: { type: 'string', enum: ['Low', 'Medium', 'High'], default: 'Medium' },
        status: { type: 'string', enum: ['pending', 'in-progress', 'completed', 'onhold', 'reopen'], default: 'pending', description: 'Task status (defaults to pending)' },
        assigneeNameOrEmail: { type: 'string', description: 'Optional assignee' },
        confirmed: { type: 'boolean', default: false, description: 'Set to true ONLY after user confirms the Preview Card.' }
      },
      required: ['clientNameOrId', 'serviceName', 'title']
    },
    permissionCheck: () => true,
    handler: async (args, ctx) => {
      const { clientNameOrId, serviceName, title, description = '', dueDate, priority = 'Medium', status = 'pending', assigneeNameOrEmail, confirmed = false } = args;

      const client = await findClientByNameOrId(ctx.companyCode, clientNameOrId);

      if (!client) {
        throw new Error(`Client matching '${clientNameOrId}' was not found in company ${ctx.companyCode}.`);
      }

      const allowedIds = await getAccessibleClientIdSet(ctx);
      if (allowedIds !== null && !allowedIds.has(String(client._id))) {
        throw new Error(`Permission Denied: You are not assigned as a team member on client '${client.client}'.`);
      }

      let assignedUser = ctx.user;
      if (assigneeNameOrEmail) {
        const cleanAssignee = String(assigneeNameOrEmail).trim();
        const isSelfQuery =
          cleanAssignee.toLowerCase() === String(ctx.user.email || '').toLowerCase() ||
          cleanAssignee.toLowerCase() === String(ctx.user.name || '').toLowerCase();
        if (!ctx.permissions.canAssignTeamTasks && !isSelfQuery) {
          throw new Error('Permission Denied: Regular employees can only create client tasks assigned to themselves.');
        }
        const found = await User.findOne({
          companyCode: ctx.companyCode,
          $or: [
            { email: { $regex: new RegExp(`^${escapeRegex(cleanAssignee)}$`, 'i') } },
            { name: { $regex: new RegExp(escapeRegex(cleanAssignee), 'i') } }
          ]
        });
        if (found) assignedUser = found;
      }

      const normalizedStatus = normalizeClientTaskStatus(status);
      const normalizedPriority = priority.charAt(0).toUpperCase() + priority.slice(1).toLowerCase();

      // Resolve matching active subscription & canonical service name when present
      const activeSub = Array.isArray(client.subscription)
        ? client.subscription.find(s => String(s.status || '').toLowerCase() === 'active') || client.subscription[client.subscription.length - 1]
        : null;
      const servicePool = [
        ...(Array.isArray(client.services) ? client.services : []),
        ...(Array.isArray(activeSub?.servicesSnapshot) ? activeSub.servicesSnapshot.map(s => s?.service).filter(Boolean) : []),
      ];
      const matchedService = servicePool.find(
        s => String(s).trim().toLowerCase() === String(serviceName).trim().toLowerCase()
      ) || String(serviceName).trim();

      let parsedDueDate = null;
      if (dueDate) {
        const candidate = new Date(dueDate);
        if (!Number.isNaN(candidate.getTime())) {
          parsedDueDate = candidate;
        }
      }
      const effectiveDueDate = parsedDueDate || (activeSub?.endDate ? new Date(activeSub.endDate) : new Date(Date.now() + 86400000 * 3));

      if (confirmed !== true) {
        const previewCard = renderEntityPreviewCard('CIIS CLIENT TASK PREVIEW CARD', [
          ['Title', title],
          ['Client', client.client],
          ['Service', matchedService],
          ['Assignee', `${assignedUser.name} (${assignedUser.email || ''})`],
          ['Priority', normalizedPriority],
          ['Status', normalizedStatus],
          ['Due Date', effectiveDueDate.toISOString().slice(0, 10)],
          ['Description', description || '—']
        ]);

        return {
          requiresConfirmation: true,
          message: 'Client task preview generated. Present this Preview Card to the user with 3 options (1. Create / Confirm, 2. Edit, 3. Cancel).',
          previewCard,
          options: ['Create / Confirm', 'Edit', 'Cancel'],
          taskData: { ...args, confirmed: true }
        };
      }

      const clientTask = await ClientTask.create({
        clientId: client._id,
        subscriptionId: activeSub?._id || null,
        subscriptionNo: activeSub?.subscriptionNo || null,
        planId: activeSub?.planId || client.activeClientPlan || null,
        planName: activeSub?.planName || '',
        service: matchedService,
        name: title.trim(),
        description: String(description || title).trim(),
        priority: normalizedPriority,
        status: normalizedStatus,
        completed: normalizedStatus === 'completed',
        completedAt: normalizedStatus === 'completed' ? new Date() : null,
        assigneeId: assignedUser._id,
        assignee: assignedUser.name || assignedUser.email || 'Admin',
        dueDate: effectiveDueDate,
        dueDateSource: parsedDueDate ? 'manual' : (activeSub?.endDate ? 'subscription' : 'manual'),
        activityLogs: [{
          action: 'created',
          description: `Task "${title.trim()}" created via MCP`,
          user: ctx.user._id,
          userName: ctx.user.name || ctx.user.email || 'Admin',
          createdAt: new Date()
        }]
      });

      const savedTitle = clientTask.name || title.trim();
      return {
        success: true,
        message: `Task '${savedTitle}' created successfully under service '${clientTask.service}' for client '${client.client}'.`,
        task: {
          id: clientTask._id,
          client: client.client,
          service: clientTask.service,
          title: savedTitle,
          assignedTo: assignedUser.name,
          priority: clientTask.priority,
          status: clientTask.status,
          dueDate: clientTask.dueDate
        }
      };
    }
  },

  {
    name: 'create_client_plan',
    description: 'Creates a new Client Subscription Plan with services & pricing. GATED: Requires SuperAdmin / Owner / Admin permissions. IMPORTANT: First call with confirmed: false (or omitted) to show Preview Card with 3 options (Create, Edit, Cancel).',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Plan name (e.g., Gold Plan, Premium SEO Plan)' },
        price: { type: 'number', description: 'Price of the plan in INR/currency' },
        months: { type: 'number', default: 1, description: 'Duration of the plan in months' },
        description: { type: 'string', description: 'Overview of the plan' },
        services: {
          type: 'array',
          description: 'Array of services included, e.g. [{"service": "SEO", "tasks": [{"name": "Keyword Research", "dueInDays": 5}]}]',
          items: {
            type: 'object',
            properties: {
              service: { type: 'string' },
              tasks: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string' },
                    description: { type: 'string' },
                    priority: { type: 'string', enum: ['Low', 'Medium', 'High'] },
                    dueInDays: { type: 'number' }
                  },
                  required: ['name']
                }
              }
            },
            required: ['service']
          }
        },
        confirmed: { type: 'boolean', default: false, description: 'Set to true ONLY after user confirms the Preview Card.' }
      },
      required: ['name', 'price']
    },
    permissionCheck: (ctx) => ctx.permissions.canCreateClientPlans,
    handler: async (args, ctx) => {
      if (!ctx.permissions.canCreateClientPlans) {
        throw new Error('Permission denied: Only SuperAdmin, Company Owner, or Admin can create Client Plans.');
      }

      const { name, price, months = 1, description = '', services = [], confirmed = false } = args;

      const existing = await ClientPlan.findOne({ companyCode: ctx.companyCode, name: name.trim() });
      if (existing) {
        throw new Error(`A client plan with name '${name}' already exists in company ${ctx.companyCode}.`);
      }

      if (confirmed !== true) {
        const previewCard = renderEntityPreviewCard('CIIS CLIENT PLAN PREVIEW CARD', [
          ['Plan Name', name],
          ['Price', `₹${Number(price) || 0}`],
          ['Duration', `${Number(months) || 1} month(s)`],
          ['Services', Array.isArray(services) && services.length > 0 ? services.map(s => s.service).join(', ') : 'None'],
          ['Description', description || '—']
        ]);

        return {
          requiresConfirmation: true,
          message: 'Client plan preview generated. Present this Preview Card to the user with 3 options (1. Create / Confirm, 2. Edit, 3. Cancel).',
          previewCard,
          options: ['Create / Confirm', 'Edit', 'Cancel'],
          planData: { ...args, confirmed: true }
        };
      }

      const plan = await ClientPlan.create({
        companyCode: ctx.companyCode,
        name: name.trim(),
        price: Number(price) || 0,
        months: Number(months) || 1,
        description: description.trim(),
        services: services.map(s => ({
          service: s.service.trim(),
          tasks: (s.tasks || []).map(t => ({
            name: t.name.trim(),
            description: (t.description || '').trim(),
            priority: t.priority || 'Medium',
            dueInDays: Number(t.dueInDays) || 0
          }))
        })),
        isActive: true
      });

      return {
        success: true,
        message: `Client Plan '${plan.name}' created successfully with ${plan.services.length} services included.`,
        plan: {
          id: plan._id,
          name: plan.name,
          price: plan.price,
          months: plan.months,
          servicesCount: plan.services.length
        }
      };
    }
  },

  {
    name: 'get_client_plans',
    description: 'Lists all available client plans in the company.',
    parameters: {
      type: 'object',
      properties: {
        activeOnly: { type: 'boolean', default: true }
      }
    },
    permissionCheck: (ctx) => ctx.permissions.canManageClients,
    handler: async (args, ctx) => {
      if (!ctx.permissions.canManageClients) {
        throw new Error('Permission denied: Your role does not have permission to view client plans.');
      }
      const { activeOnly = true } = args;
      const query = { companyCode: ctx.companyCode };
      if (activeOnly) query.isActive = true;

      const plans = await ClientPlan.find(query).sort({ price: 1 }).lean();
      return {
        total: plans.length,
        plans: plans.map(p => ({
          id: p._id,
          name: p.name,
          price: p.price,
          months: p.months,
          description: p.description,
          services: p.services.map(s => s.service)
        }))
      };
    }
  },

  {
    name: 'list_client_tasks',
    description: 'Lists tasks associated with a client or specific service.',
    parameters: {
      type: 'object',
      properties: {
        clientNameOrId: { type: 'string', description: 'Client name or ID' },
        status: { type: 'string', enum: ['pending', 'in-progress', 'completed', 'overdue', 'onhold', 'reopen', 'Pending', 'In Progress', 'Completed', 'all'], default: 'all' }
      },
      required: ['clientNameOrId']
    },
    permissionCheck: () => true,
    handler: async (args, ctx) => {
      const { clientNameOrId, status = 'all' } = args;
      const client = await findClientByNameOrId(ctx.companyCode, clientNameOrId);

      if (!client) {
        throw new Error(`Client matching '${clientNameOrId}' not found.`);
      }

      const allowedIds = await getAccessibleClientIdSet(ctx);
      if (allowedIds !== null && !allowedIds.has(String(client._id))) {
        throw new Error(`Permission Denied: You are not assigned as a team member on client '${client.client}'.`);
      }

      const query = { clientId: client._id };
      if (status && String(status).toLowerCase() !== 'all') {
        query.status = normalizeClientTaskStatus(status);
      }

      const tasks = await ClientTask.find(query)
        .populate('assigneeId', 'name email')
        .sort({ createdAt: -1 })
        .limit(30)
        .lean();

      return {
        client: client.client,
        total: tasks.length,
        tasks: tasks.map(t => ({
          id: t._id,
          service: t.service,
          title: t.name || t.title,
          status: t.status,
          priority: t.priority,
          assignedTo: t.assignee || t.assigneeId?.name || 'Unassigned',
          dueDate: t.dueDate
        }))
      };
    }
  },

  {
    name: 'list_clients_overview',
    description: 'Lists clients and their active services in your workspace. Admins/Managers see all company clients; regular employees see ONLY the clients where they are added as a team member/project manager or have assigned tasks.',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Optional client or company name search filter' },
        limit: { type: 'number', default: 20 }
      }
    },
    permissionCheck: () => true,
    handler: async (args, ctx) => {
      const { search = '', limit = 20 } = args || {};
      const allowedIds = await getAccessibleClientIdSet(ctx);

      if (allowedIds !== null && allowedIds.size === 0) {
        return { total: 0, clients: [] };
      }

      const query = { companyCode: ctx.companyCode };
      if (allowedIds !== null) {
        query._id = { $in: Array.from(allowedIds) };
      }
      if (search && String(search).trim()) {
        const regex = new RegExp(escapeRegex(String(search).trim()), 'i');
        query.$or = [{ client: regex }, { company: regex }];
      }

      const canSeePrivateContact = Boolean(ctx.permissions.canManageClients);
      const selectFields = canSeePrivateContact
        ? 'client company services activePlan status email phone createdAt'
        : 'client company services status createdAt';

      const clients = await Client.find(query)
        .select(selectFields)
        .sort({ createdAt: -1 })
        .limit(Math.min(Number(limit) || 20, 50))
        .lean();

      return {
        total: clients.length,
        clients: clients.map(c => ({
          id: c._id,
          name: c.client,
          company: c.company,
          services: Array.isArray(c.services) ? c.services : [],
          ...(canSeePrivateContact ? { email: c.email, phone: c.phone } : {}),
          status: c.status || 'Active'
        }))
      };
    }
  }
];

module.exports = clientTools;
