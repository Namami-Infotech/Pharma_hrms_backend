const db = require('../../config/db');
const { ensureCasualLeaveAccrual } = require('../leave/leaveHelper');

const addDateRange = (dateKeys, startDate, endDate) => {
  const current = new Date(`${startDate}T00:00:00.000Z`);
  const end = new Date(`${endDate}T00:00:00.000Z`);
  if (isNaN(current.getTime()) || isNaN(end.getTime())) return;

  while (current <= end) {
    dateKeys.add(current.toISOString().slice(0, 10));
    current.setUTCDate(current.getUTCDate() + 1);
  }
};

const getSalaryRecords = async (req, res) => {
  const response = { success: false, message: '', data: [] };

  const query = req.query || {};
  const body = req.body || {};
  const month = parseInt(query.month || body.month || (new Date().getMonth() + 1), 10);
  const year = parseInt(query.year || body.year || new Date().getFullYear(), 10);
  const tenantId = query.Tenent_Id || query.tenant_id || body.Tenent_Id || null;

  if (isNaN(month) || isNaN(year)) {
    response.message = 'Month and year are required and must be numbers.';
    return res.status(400).json(response);
  }

  // 1. Month restriction: salary records only available for previous completed months
  // "in salary slip and salary details will come only for previous month from current month"
  const now = new Date();
  const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const maxAllowedYear = prevDate.getFullYear();
  const maxAllowedMonth = prevDate.getMonth() + 1;

  if (year > maxAllowedYear || (year === maxAllowedYear && month > maxAllowedMonth)) {
    response.success = false;
    response.message = 'Salary records can only be generated for completed months (previous month). Current and future months are not completed yet.';
    response.data = [];
    return res.json(response);
  }

  const daysInMonth = new Date(year, month, 0).getDate();
  const monthStr = month < 10 ? '0' + month : month;
  const firstDay = `${year}-${monthStr}-01`;
  const lastDay = `${year}-${monthStr}-${String(daysInMonth).padStart(2, '0')}`;

  try {
    // 1. Fetch holiday dates so they can be counted once with attendance and weekly offs.
    const holidayDateKeys = new Set();
    try {
      const [holRows] = await db.query(
        `SELECT DISTINCT DATE_FORMAT(date, '%Y-%m-%d') AS holidayDate
         FROM Holidays
         WHERE date BETWEEN ? AND ?`,
        [firstDay, lastDay]
      );
      for (const row of holRows) {
        if (row.holidayDate) holidayDateKeys.add(String(row.holidayDate).slice(0, 10));
      }
    } catch (_) {}

    // 2. Fetch all active employees who joined on or before this month
    // "joining month se pehle ka generate ni hoga"
    let empQuery = `
      SELECT 
        e.id, e.EmpId, e.Name, e.Department, e.Designation, e.Shift, e.WeekOff, e.JoinDate,
        DATE_FORMAT(e.JoinDate, '%Y-%m-%d') as joinDateKey,
        COALESCE(e.da, 0) as da,
        COALESCE(ss.gross_salary, 0) as ss_gross,
        COALESCE(ss.basic_salary, s_old.Basic_Salary, e.basic_salary, 0) as basic_salary,
        COALESCE(ss.hra, e.hra, 0) as hra,
        COALESCE(ss.conveyance, e.conveyance, 0) as conveyance,
        COALESCE(ss.special_allowance, e.special_allowance, 0) as special_allowance,
        COALESCE(ss.epf, e.pf_deduction, 0) as epf,
        COALESCE(ss.esi, e.esi_deduction, 0) as esi,
        COALESCE(ss.other_deduction, e.other_deduction, 0) as other_deduction,
        COALESCE(e.lwf, 0) as lwf,
        COALESCE(e.tds, 0) as tds,
        COALESCE(e.advance, 0) as advance
      FROM Employees e
      LEFT JOIN salary_structure_new ss ON e.EmpId = ss.empId
      LEFT JOIN salary_structure s_old ON e.EmpId = s_old.EmpId
      WHERE COALESCE(e.IsActive, 1) = 1
        AND (e.JoinDate IS NULL OR e.JoinDate <= ?)
    `;
    const params = [lastDay];
    if (tenantId) {
      empQuery += ` AND (e.Tenent_Id = ? OR e.Tenent_Id IS NULL)`;
      params.push(tenantId);
    }
    empQuery += ` ORDER BY e.id DESC`;

    const [employees] = await db.query(empQuery, params);

    if (!employees || employees.length === 0) {
      response.message = 'No active employees found.';
      return res.json(response);
    }

    // 3. Fetch actual attendance dates for this month & year
    const attendanceDateMap = {};
    try {
      const [attRows] = await db.query(
        `SELECT EmpId, DATE_FORMAT(att_date, '%Y-%m-%d') as attendanceDate FROM (
           SELECT EmpId, Date as att_date FROM Attendance 
           WHERE MONTH(Date) = ? AND YEAR(Date) = ? AND (Status IS NULL OR LOWER(Status) != 'absent')
           UNION
           SELECT EmpId, DateTime as att_date FROM Attendance 
           WHERE MONTH(DateTime) = ? AND YEAR(DateTime) = ? AND (Status IS NULL OR LOWER(Status) != 'absent')
         ) as combined
         WHERE att_date IS NOT NULL
         GROUP BY EmpId, DATE_FORMAT(att_date, '%Y-%m-%d')`,
        [month, year, month, year]
      );
      for (const row of attRows) {
        if (!attendanceDateMap[row.EmpId]) attendanceDateMap[row.EmpId] = new Set();
        if (row.attendanceDate) attendanceDateMap[row.EmpId].add(String(row.attendanceDate).slice(0, 10));
      }
    } catch (_) {}

    // 4. Fetch approved casual leaves for this month
    const leaveRangesMap = {};
    try {
      const [leaveRows] = await db.query(
        `SELECT EmpId,
                DATE_FORMAT(StartDate, '%Y-%m-%d') AS startDate,
                DATE_FORMAT(EndDate, '%Y-%m-%d') AS endDate
         FROM Leaves
         WHERE category = 'CL' AND Status = 'Approved'
           AND StartDate <= ? AND EndDate >= ?
        `,
        [lastDay, firstDay]
      );
      for (const row of leaveRows) {
        if (!leaveRangesMap[row.EmpId]) leaveRangesMap[row.EmpId] = [];
        leaveRangesMap[row.EmpId].push({ startDate: row.startDate, endDate: row.endDate });
      }
    } catch (_) {}

    // 5. Fetch approved advance requests for this month
    const advanceMap = {};
    try {
      const [advRows] = await db.query(
        `SELECT EmpId, SUM(amount) AS totalAdvance 
         FROM advance_requests 
         WHERE deduction_month = ? AND deduction_year = ? AND status = 'Approved'
         GROUP BY EmpId`,
        [month, year]
      );
      for (const row of advRows) {
        advanceMap[row.EmpId] = parseFloat(row.totalAdvance) || 0;
      }
    } catch (_) {}

    // 6. Fetch approved employee expenses for this month
    const expenseMap = {};
    try {
      const [expRows] = await db.query(
        `SELECT empId, SUM(expenseAmount) AS totalExp 
         FROM ExpenseDetails 
         WHERE MONTH(expenseDate) = ? AND YEAR(expenseDate) = ? AND (LOWER(Status) = 'approved' OR LOWER(Status) = 'cleared')
         GROUP BY empId`,
        [month, year]
      );
      for (const row of expRows) {
        expenseMap[row.empId] = parseFloat(row.totalExp) || 0;
      }
      // Fallback check on Expenses table
      const [expRows2] = await db.query(
        `SELECT EmpId, SUM(Amount) AS totalExp 
         FROM Expenses 
         WHERE MONTH(BillDate) = ? AND YEAR(BillDate) = ? AND (LOWER(Status) = 'approved' OR LOWER(Status) = 'cleared')
         GROUP BY EmpId`,
        [month, year]
      );
      for (const row of expRows2) {
        if (!expenseMap[row.EmpId]) {
          expenseMap[row.EmpId] = parseFloat(row.totalExp) || 0;
        }
      }
    } catch (_) {}

    // 7. Calculate dynamic salary record for each employee
    const records = [];
    for (const emp of employees) {
      const empId = emp.EmpId;
      try {
        await ensureCasualLeaveAccrual(empId);
      } catch (_) {}

      // Attendance & Leaves
      const joinDateKey = emp.joinDateKey ? String(emp.joinDateKey).slice(0, 10) : null;
      const firstEligibleDate = joinDateKey && joinDateKey > firstDay ? joinDateKey : firstDay;
      const eligibleAttendanceDateKeys = new Set(
        [...(attendanceDateMap[empId] || [])].filter(dateKey => dateKey >= firstEligibleDate && dateKey <= lastDay)
      );
      const paidCasualLeaveDateKeys = new Set();
      for (const leave of leaveRangesMap[empId] || []) {
        const startDate = String(leave.startDate).slice(0, 10);
        const endDate = String(leave.endDate).slice(0, 10);
        const clippedStart = startDate > firstEligibleDate ? startDate : firstEligibleDate;
        const clippedEnd = endDate < lastDay ? endDate : lastDay;
        if (clippedStart <= clippedEnd) addDateRange(paidCasualLeaveDateKeys, clippedStart, clippedEnd);
      }
      const presentDays = eligibleAttendanceDateKeys.size;
      const paidLeaveDays = paidCasualLeaveDateKeys.size;
      const totalWorkingDaysAttended = new Set([
        ...eligibleAttendanceDateKeys,
        ...paidCasualLeaveDateKeys,
      ]).size;

      // Weekly Off Calculation for employee
      // "employee add pe weekoff add ho rha hai and employee ke weekoff pe basic salary ni cut hogi bt day allowance hogi dA only working days ke liye hai"
      const weekOffName = emp.WeekOff || 'Sunday';
      const daysOfWeek = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
      const cleanName = String(weekOffName).toLowerCase().trim();
      const weekOffDay = daysOfWeek.indexOf(cleanName);
      const weekOffDateKeys = new Set();
      const firstEligibleDay = parseInt(firstEligibleDate.slice(8, 10), 10);
      for (let day = firstEligibleDay; day <= daysInMonth; day++) {
        const date = new Date(year, month - 1, day);
        if (date.getDay() === (weekOffDay === -1 ? 0 : weekOffDay)) {
          weekOffDateKeys.add(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`);
        }
      }
      const eligibleWeeklyOffs = weekOffDateKeys.size;
      const eligibleHolidayDateKeys = new Set(
        [...holidayDateKeys].filter(dateKey => dateKey >= firstEligibleDate && dateKey <= lastDay)
      );

      // Count each paid calendar date once, including holidays and weekly offs.
      const paidDateKeys = new Set([...eligibleAttendanceDateKeys, ...paidCasualLeaveDateKeys]);
      let basicPayableDays = 0;
      if (paidDateKeys.size > 0) {
        for (const dateKeys of [weekOffDateKeys, eligibleHolidayDateKeys]) {
          for (const dateKey of dateKeys) paidDateKeys.add(dateKey);
        }
        basicPayableDays = Math.min(daysInMonth, paidDateKeys.size);
      }
      const basicDayRatio = daysInMonth > 0 ? (basicPayableDays / daysInMonth) : 0;

      // 1. Defined Monthly Salary Structure
      let definedBasic = parseFloat(emp.basic_salary) || 0;
      let definedDa = parseFloat(emp.da) || 0;
      let definedHra = parseFloat(emp.hra) || 0;
      let definedConv = parseFloat(emp.conveyance) || 0;
      let definedSpecial = parseFloat(emp.special_allowance) || 0;
      let definedGross = Math.round(definedBasic + definedHra + definedConv + definedSpecial);

      if (definedGross === 0) {
        // Fallback default defined package for staff without explicit salary structure
        definedBasic = 20000;
        definedHra = Math.round(definedBasic * 0.25);
        definedConv = 1600;
        definedSpecial = Math.round(definedBasic * 0.1);
        definedGross = definedBasic + definedHra + definedConv + definedSpecial;
      }


      // 2. Actual Earnings:
      // Basic, HRA, Conv, Special allowance: payable on basicPayableDays (weekoff NOT cut)
      const actualBasic = Math.round(definedBasic * basicDayRatio);
      const actualHra = Math.round(definedHra * basicDayRatio);
      const actualConv = Math.round(definedConv * basicDayRatio);
      const actualSpecial = Math.round(definedSpecial * basicDayRatio);

      // DA (Day Allowance): "bt day allowance hogi dA only working days ke liye hai"
      // DA is earned strictly on actual working days (presentDays), NOT on weekoffs:
      let actualDa = 0;
      if (definedDa > 0 && presentDays > 0) {
        actualDa = Math.round(definedDa * presentDays);
      }

      const totalEarning = actualBasic + actualDa + actualHra + actualConv + actualSpecial;

      // 3. Deductions (pro-rated configured deductions and approved advance)
      const epfRate = parseFloat(emp.epf) || 0;
      const esiRate = parseFloat(emp.esi) || 0;
      const otherRate = parseFloat(emp.other_deduction) || 0;
      const actualPf = Math.min(totalEarning, Math.round(epfRate * basicDayRatio));
      const actualEsi = Math.min(totalEarning, Math.round(esiRate * basicDayRatio));
      const actualOther = Math.min(totalEarning, Math.round(otherRate * basicDayRatio));
      const actualLwf = Math.min(totalEarning, Math.round((parseFloat(emp.lwf) || 0) * basicDayRatio));
      const actualTds = Math.min(totalEarning, Math.round((parseFloat(emp.tds) || 0) * basicDayRatio));
      const approvedAdvance = advanceMap[empId] || 0;
      const advance = approvedAdvance > 0 ? approvedAdvance : (parseFloat(emp.advance) || 0);
      const actualAdvance = Math.min(
        totalEarning,
        approvedAdvance > 0 ? Math.round(approvedAdvance) : Math.round(advance * basicDayRatio)
      );
      const totalDeductions = Math.min(
        totalEarning,
        actualPf + actualEsi + actualOther + actualLwf + actualTds + actualAdvance
      );

      // 4. Employee approved expenses (Reimbursement)
      const approvedExpense = expenseMap[empId] || 0;
      const reimbursement = Math.round(approvedExpense);

      // 5. Net Take Home
      const netSalary = Math.max(0, totalEarning - totalDeductions + reimbursement);

      records.push({
        id: emp.id,
        EmpId: emp.EmpId,
        Name: emp.Name,
        Department: emp.Department || 'Operations',
        Designation: emp.Designation || 'Staff',
        Month: month,
        Year: year,
        TotalDays: daysInMonth,
        TotalWorkingDays: totalWorkingDaysAttended, // Shows actual attendance days
        PresentDays: presentDays,
        LeaveDays: paidLeaveDays,
        WeekOffDays: eligibleWeeklyOffs,
        PaidDays: basicPayableDays,
        TotalGrossSalary: definedGross, // Gross package excluding DA (Basic + HRA + Conv. + Special)
        GrossSalary: definedGross,      // Defined gross package alias
        TotalEarning: totalEarning,     // Actual earnings as per attendance, weekoffs & DA rules
        TotalDeductions: totalDeductions, // PF, ESI, other, LWF, TDS, and advance
        OtherDeduction: actualOther,
        Expense: reimbursement,
        Reimbursement: reimbursement,
        NetSalary: netSalary,
        Status: totalWorkingDaysAttended > 0 ? 'Paid' : 'Pending',
      });
    }

    response.success = true;
    response.data = records;
    response.message = 'Salary records fetched successfully.';
    return res.json(response);
  } catch (err) {
    console.error('Error in getSalaryRecords:', err);
    response.message = `Database Error: ${err.message}`;
    return res.status(500).json(response);
  }
};

module.exports = getSalaryRecords;