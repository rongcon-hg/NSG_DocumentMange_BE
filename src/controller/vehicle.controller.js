const Vehicle = require("../models/vehicle.model");
const Driver = require("../models/driver.model");
const VehicleBooking = require("../models/vehicleBooking.model");
const User = require("../models/user.model");
const Department = require("../models/department.model");
const emailService = require("../service/NodeMailer.service/email");
const zaloOAService = require("../services/zaloOA.service");
const routingService = require("../service/routing.service");

// -------------------------------------------------------------
// Helper: Gửi email thông báo đơn đăng ký xe cho BGH
// -------------------------------------------------------------
const sendVehicleBookingRegistrationEmail = async (booking, creatorUser, approverUser) => {
  try {
    if (!approverUser || !approverUser.email) return false;
    const { getTransporterAndSender, formatVietnameseDateTime, applySystemBranding } = emailService;
    // Sử dụng getTransporterAndSender từ email.js nếu có export
    // Hoặc gửi qua service
    if (typeof emailService.sendVehicleBookingNotificationEmail === "function") {
      return await emailService.sendVehicleBookingNotificationEmail(booking, creatorUser, approverUser);
    }
    return true;
  } catch (err) {
    console.error("Lỗi gửi email đăng ký xe:", err);
    return false;
  }
};

// Helper kiểm tra một user có thuộc BGH (Hiệu trưởng, Phó Hiệu trưởng, Q. Hiệu trưởng) hoặc Admin/Manager không
const checkUserIsBgh = async (userId) => {
  if (!userId) return false;
  try {
    const user = await User.findById(userId).populate("position department");
    if (!user) return false;
    const userRole = (user.role || "").toUpperCase();
    if (userRole === "ADMIN" || userRole === "MANAGER") return true;

    const posCode = (user.position?.positionCode || user.position?.abbreviation || "").toUpperCase();
    const posName = (user.position?.positionName || user.position?.name || "").toLowerCase();
    const deptCode = (user.department?.departmentCode || "").toUpperCase();
    const deptName = (user.department?.departmentName || "").toLowerCase();

    // Loại trừ nguyên hiệu trưởng, cựu hiệu trưởng
    const isFormerLeader =
      posName.includes("nguyên") ||
      posName.includes("cựu") ||
      ["NHT", "NPHT"].includes(posCode);
    if (isFormerLeader) return false;

    if (userRole === "BGH") return true;

    return (
      deptCode === "BGH" ||
      deptName.includes("giám hiệu") ||
      ["HT", "PHT", "QHT"].includes(posCode) ||
      posName.includes("hiệu trưởng") ||
      posName.includes("phó hiệu trưởng")
    );
  } catch (err) {
    console.error("Lỗi kiểm tra quyền BGH:", err);
    return false;
  }
};

// =============================================================
// I. QUẢN LÝ DANH MỤC PHƯƠNG TIỆN (VEHICLE)
// =============================================================

// Lấy danh sách phương tiện
const getAllVehicles = async (req, res) => {
  try {
    const { status, search } = req.query;
    const query = { isActive: true };
    if (status && status !== "ALL") query.status = status;
    if (search) {
      query.$or = [
        { name: { $regex: search, $options: "i" } },
        { licensePlate: { $regex: search, $options: "i" } },
      ];
    }
    const vehicles = await Vehicle.find(query).populate("defaultDriver").sort({ createdAt: -1 });

    // Kiểm tra đồng bộ các chuyến đi đang IN_PROGRESS
    const activeTrips = await VehicleBooking.find({ dispatchStatus: "IN_PROGRESS" }).select("assignedVehicle bookingCode");
    const activeVehicleMap = {};
    activeTrips.forEach((t) => {
      if (t.assignedVehicle) {
        activeVehicleMap[t.assignedVehicle.toString()] = t.bookingCode;
      }
    });

    const enrichedVehicles = vehicles.map((v) => {
      const vObj = v.toObject();
      const currentBookingCode = activeVehicleMap[v._id.toString()];
      if (currentBookingCode) {
        if (vObj.status !== "MAINTENANCE" && vObj.status !== "INACTIVE") {
          vObj.status = "IN_USE";
        }
        vObj.activeBookingCode = currentBookingCode;
      } else if (vObj.status === "IN_USE") {
        vObj.status = "AVAILABLE";
      }
      return vObj;
    });

    return res.status(200).json({ success: true, data: enrichedVehicles });
  } catch (error) {
    console.error("Lỗi lấy danh sách xe:", error);
    return res.status(500).json({ success: false, message: "Lỗi hệ thống khi tải danh sách xe" });
  }
};

// Tạo phương tiện mới (Admin/Manager/Quản lý xe)
const createVehicle = async (req, res) => {
  try {
    const { name, licensePlate, seats, vehicleType, defaultDriver, notes, currentMileage } = req.body;
    if (!name || !licensePlate || !seats) {
      return res.status(400).json({ success: false, message: "Vui lòng nhập đầy đủ tên xe, biển số và số chỗ" });
    }

    const existing = await Vehicle.findOne({ licensePlate: licensePlate.trim().toUpperCase() });
    if (existing) {
      return res.status(400).json({ success: false, message: "Biển số xe này đã tồn tại trong hệ thống" });
    }

    const newVehicle = new Vehicle({
      name: name.trim(),
      licensePlate: licensePlate.trim().toUpperCase(),
      seats: Number(seats),
      vehicleType: vehicleType || "van",
      defaultDriver: defaultDriver || null,
      notes: notes || "",
      currentMileage: Number(currentMileage) || 0,
    });

    await newVehicle.save();
    return res.status(201).json({ success: true, message: "Thêm phương tiện thành công", data: newVehicle });
  } catch (error) {
    console.error("Lỗi tạo xe:", error);
    return res.status(500).json({ success: false, message: error.message || "Lỗi tạo phương tiện" });
  }
};

// Cập nhật phương tiện
const updateVehicle = async (req, res) => {
  try {
    const { id } = req.params;
    const vehicle = await Vehicle.findById(id);
    if (!vehicle) {
      return res.status(404).json({ success: false, message: "Không tìm thấy phương tiện" });
    }

    const { name, licensePlate, seats, vehicleType, status, defaultDriver, notes, currentMileage } = req.body;

    if (licensePlate && licensePlate.trim().toUpperCase() !== vehicle.licensePlate) {
      const existing = await Vehicle.findOne({ licensePlate: licensePlate.trim().toUpperCase() });
      if (existing) {
        return res.status(400).json({ success: false, message: "Biển số xe đã được sử dụng bởi phương tiện khác" });
      }
      vehicle.licensePlate = licensePlate.trim().toUpperCase();
    }

    if (name) vehicle.name = name.trim();
    if (seats) vehicle.seats = Number(seats);
    if (vehicleType) vehicle.vehicleType = vehicleType;
    if (status) vehicle.status = status;
    if (defaultDriver !== undefined) vehicle.defaultDriver = defaultDriver || null;
    if (notes !== undefined) vehicle.notes = notes;
    if (currentMileage !== undefined) vehicle.currentMileage = Number(currentMileage);

    await vehicle.save();
    return res.status(200).json({ success: true, message: "Cập nhật phương tiện thành công", data: vehicle });
  } catch (error) {
    console.error("Lỗi cập nhật xe:", error);
    return res.status(500).json({ success: false, message: error.message || "Lỗi cập nhật xe" });
  }
};

// Xóa (vô hiệu hóa) phương tiện
const deleteVehicle = async (req, res) => {
  try {
    const { id } = req.params;
    const vehicle = await Vehicle.findById(id);
    if (!vehicle) return res.status(404).json({ success: false, message: "Không tìm thấy xe" });

    vehicle.isActive = false;
    await vehicle.save();
    return res.status(200).json({ success: true, message: "Xóa phương tiện thành công" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Lỗi xóa xe" });
  }
};

// =============================================================
// II. QUẢN LÝ DANH MỤC TÀI XẾ (DRIVER)
// =============================================================

// Lấy danh sách tài xế
const getAllDrivers = async (req, res) => {
  try {
    const { status, search } = req.query;
    const query = { isActive: true };
    if (status && status !== "ALL") query.status = status;
    if (search) {
      query.$or = [
        { fullName: { $regex: search, $options: "i" } },
        { phone: { $regex: search, $options: "i" } },
      ];
    }
    const drivers = await Driver.find(query).populate("userAccount", "userName email").sort({ createdAt: -1 });

    // Kiểm tra đồng bộ các chuyến đi đang IN_PROGRESS
    const activeTrips = await VehicleBooking.find({ dispatchStatus: "IN_PROGRESS" }).select("assignedDriver bookingCode");
    const activeDriverMap = {};
    activeTrips.forEach((t) => {
      if (t.assignedDriver) {
        activeDriverMap[t.assignedDriver.toString()] = t.bookingCode;
      }
    });

    const enrichedDrivers = drivers.map((d) => {
      const dObj = d.toObject();
      const currentBookingCode = activeDriverMap[d._id.toString()];
      if (currentBookingCode) {
        if (dObj.status !== "OFF_DUTY" && dObj.status !== "INACTIVE") {
          dObj.status = "ON_TRIP";
        }
        dObj.activeBookingCode = currentBookingCode;
      } else if (dObj.status === "ON_TRIP") {
        dObj.status = "AVAILABLE";
      }
      return dObj;
    });

    return res.status(200).json({ success: true, data: enrichedDrivers });
  } catch (error) {
    console.error("Lỗi lấy danh sách tài xế:", error);
    return res.status(500).json({ success: false, message: "Lỗi hệ thống khi tải danh sách tài xế" });
  }
};

// Thêm tài xế mới
const createDriver = async (req, res) => {
  try {
    const { fullName, phone, licenseClass, licenseNumber, userAccount, notes } = req.body;
    if (!fullName || !phone) {
      return res.status(400).json({ success: false, message: "Vui lòng nhập họ tên và số điện thoại tài xế" });
    }

    const newDriver = new Driver({
      fullName: fullName.trim(),
      phone: phone.trim(),
      licenseClass: licenseClass || "D",
      licenseNumber: licenseNumber || "",
      userAccount: userAccount || null,
      notes: notes || "",
    });

    await newDriver.save();
    return res.status(201).json({ success: true, message: "Thêm tài xế thành công", data: newDriver });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || "Lỗi tạo tài xế" });
  }
};

// Cập nhật tài xế
const updateDriver = async (req, res) => {
  try {
    const { id } = req.params;
    const driver = await Driver.findById(id);
    if (!driver) return res.status(404).json({ success: false, message: "Không tìm thấy tài xế" });

    const { fullName, phone, licenseClass, licenseNumber, userAccount, status, notes } = req.body;
    if (fullName) driver.fullName = fullName.trim();
    if (phone) driver.phone = phone.trim();
    if (licenseClass) driver.licenseClass = licenseClass;
    if (licenseNumber !== undefined) driver.licenseNumber = licenseNumber;
    if (userAccount !== undefined) driver.userAccount = userAccount || null;
    if (status) driver.status = status;
    if (notes !== undefined) driver.notes = notes;

    await driver.save();
    return res.status(200).json({ success: true, message: "Cập nhật thông tin tài xế thành công", data: driver });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || "Lỗi cập nhật tài xế" });
  }
};

// Xóa tài xế
const deleteDriver = async (req, res) => {
  try {
    const { id } = req.params;
    const driver = await Driver.findById(id);
    if (!driver) return res.status(404).json({ success: false, message: "Không tìm thấy tài xế" });

    driver.isActive = false;
    await driver.save();
    return res.status(200).json({ success: true, message: "Xóa tài xế thành công" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Lỗi xóa tài xế" });
  }
};

// =============================================================
// III. ĐĂNG KÝ VÀ QUY TRÌNH ĐIỀU XE (VEHICLE BOOKING)
// =============================================================

// Tạo đơn đăng ký xe
const createBooking = async (req, res) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const userRole = (req.user?.role || "").toLowerCase();
    const user = await User.findById(userId).populate("department");
    if (!user) return res.status(401).json({ success: false, message: "Không tìm thấy thông tin người dùng" });

    const {
      onBehalfOfUser,
      contactPhone,
      passengersCount,
      passengerNames,
      purpose,
      route,
      departureLocation,
      destination,
      departureTime,
      departureHour,
      estimatedReturnTime,
      vehicleType,
      requiredSeats,
      notes,
      targetApprover,
      waypoints,
      totalDistanceKm,
      isRoundTrip,
      estimatedDurationMinutes,
      distanceCalculationMethod,
    } = req.body;

    if (!purpose || (!route && (!waypoints || waypoints.length === 0)) || !departureTime || !estimatedReturnTime || !targetApprover) {
      return res.status(400).json({
        success: false,
        message: "Vui lòng điền đầy đủ các thông tin bắt buộc: Mục đích, Lộ trình, Ngày xuất phát, Ngày về và BGH duyệt",
      });
    }

    const approver = await User.findById(targetApprover);
    if (!approver) {
      return res.status(400).json({ success: false, message: "Người duyệt (BGH) được chọn không tồn tại" });
    }

    // Tự động chuẩn hóa chuỗi lộ trình từ waypoints nếu có
    let finalRoute = (route || "").trim();
    let finalDepartureLocation = departureLocation || "Trường Cao đẳng Bách khoa Nam Sài Gòn";
    let finalDestination = destination || "";

    if (Array.isArray(waypoints) && waypoints.length > 0) {
      finalDepartureLocation = waypoints[0]?.name || waypoints[0]?.address || finalDepartureLocation;
      const nonReturnStops = waypoints.filter((w) => !w.isRoundTripReturn);
      if (nonReturnStops.length > 1) {
        finalDestination = nonReturnStops[nonReturnStops.length - 1]?.name || nonReturnStops[nonReturnStops.length - 1]?.address || finalDestination;
      } else {
        finalDestination = waypoints[waypoints.length - 1]?.name || waypoints[waypoints.length - 1]?.address || finalDestination;
      }

      if (!finalRoute) {
        const stopNames = waypoints.map((w) => w.name || w.address);
        finalRoute = stopNames.join(" ➔ ");
        if (totalDistanceKm && Number(totalDistanceKm) > 0) {
          finalRoute += ` (~${totalDistanceKm} km)`;
        }
      }
    }

    // Nếu tài khoản Manager/Admin đăng ký hộ cho Cấp trưởng
    let effectiveRequesterId = userId;
    let effectiveRequesterName = user.name || user.fullName || user.userName || "";
    let effectiveDeptId = user.department?._id || user.department;
    let effectiveDeptName = user.department?.departmentName || user.department?.name || "";
    let effectivePhone = contactPhone || user.mobile || user.phone || "";
    let isRegisteredOnBehalf = false;

    if (onBehalfOfUser && ["manager", "admin"].includes(userRole)) {
      const targetUser = await User.findById(onBehalfOfUser).populate("department");
      if (targetUser) {
        effectiveRequesterId = targetUser._id;
        effectiveRequesterName = targetUser.name || targetUser.fullName || targetUser.userName || "";
        effectiveDeptId = targetUser.department?._id || targetUser.department;
        effectiveDeptName = targetUser.department?.departmentName || targetUser.department?.name || "";
        effectivePhone = contactPhone || targetUser.mobile || targetUser.phone || "";
        isRegisteredOnBehalf = true;
      }
    }

    const booking = new VehicleBooking({
      requester: effectiveRequesterId,
      requesterName: effectiveRequesterName,
      department: effectiveDeptId,
      departmentName: effectiveDeptName,
      contactPhone: effectivePhone,
      createdBy: userId,
      createdByName: user.name || "",
      onBehalfOf: isRegisteredOnBehalf,
      passengersCount: Number(passengersCount) || 1,
      passengerNames: passengerNames || "",
      purpose: purpose.trim(),
      route: finalRoute,
      departureLocation: finalDepartureLocation,
      destination: finalDestination,
      waypoints: Array.isArray(waypoints) ? waypoints : [],
      totalDistanceKm: Number(totalDistanceKm) || 0,
      isRoundTrip: isRoundTrip !== false,
      estimatedDurationMinutes: Number(estimatedDurationMinutes) || 0,
      distanceCalculationMethod: distanceCalculationMethod || "ROUTING_API",
      departureTime: new Date(departureTime),
      departureHour: departureHour || "",
      estimatedReturnTime: new Date(estimatedReturnTime),
      vehicleType: vehicleType || "SCHOOL_VEHICLE",
      requiredSeats: Number(requiredSeats) || 7,
      notes: notes || "",
      targetApprover,
      approvalStatus: "PENDING",
      dispatchStatus: "UNASSIGNED",
    });

    await booking.save();

    // Gửi email thông báo cho BGH
    try {
      if (typeof emailService.sendVehicleBookingNotificationEmail === "function") {
        emailService.sendVehicleBookingNotificationEmail(booking, user, approver);
      }
    } catch (e) {
      console.warn("Lỗi gửi mail thông báo xe:", e);
    }

    // Gửi thông báo Bot Zalo cho BGH
    try {
      if (typeof zaloOAService.notifyVehicleBookingCreated === "function") {
        zaloOAService.notifyVehicleBookingCreated(booking, user, approver).catch((err) => {
          console.warn("Lỗi gửi Zalo thông báo đơn xe mới:", err?.message);
        });
      }
    } catch (e) {
      console.warn("Lỗi gọi Zalo thông báo xe:", e);
    }

    return res.status(201).json({
      success: true,
      message: "Tạo đơn đăng ký xe thành công! Yêu cầu đã được chuyển tới BGH phê duyệt.",
      data: booking,
    });
  } catch (error) {
    console.error("Lỗi tạo đơn đăng ký xe:", error);
    return res.status(500).json({ success: false, message: error.message || "Lỗi tạo đơn đăng ký xe" });
  }
};

// Cập nhật phiếu đăng ký xe (Chỉ cho phép khi BGH chưa duyệt - PENDING)
const updateBooking = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id || req.user?._id;
    const userRole = (req.user?.role || "").toLowerCase();
    const isAdminOrManager = ["admin", "manager"].includes(userRole);

    const booking = await VehicleBooking.findById(id);
    if (!booking) {
      return res.status(404).json({ success: false, message: "Không tìm thấy đơn đăng ký xe" });
    }

    // Kiểm tra trạng thái:
    // - Với người dùng thông thường: Chỉ cho phép chỉnh sửa khi BGH chưa duyệt (PENDING)
    // - Với Quản trị viên (Admin/Manager): Cho phép chỉnh sửa thông tin lịch trình, mục đích, thời gian, tài xế/xe kể cả khi đã duyệt/đã xếp xe (trừ khi chuyến đi đã hoàn thành hoặc đã hủy)
    if (!isAdminOrManager && booking.approvalStatus !== "PENDING") {
      return res.status(400).json({
        success: false,
        message: "Phiếu đăng ký này đã được Ban Giám Hiệu xử lý hoặc không ở trạng thái chờ duyệt, không thể chỉnh sửa!",
      });
    }

    if (isAdminOrManager && ["COMPLETED", "CANCELLED"].includes(booking.dispatchStatus)) {
      return res.status(400).json({
        success: false,
        message: "Chuyến đi đã hoàn thành hoặc đã hủy, không thể chỉnh sửa!",
      });
    }

    // Kiểm tra quyền: Người tạo phiếu (requester hoặc createdBy) hoặc Admin/Manager
    const isOwner =
      booking.requester?.toString() === userId.toString() ||
      booking.createdBy?.toString() === userId.toString();

    if (!isOwner && !isAdminOrManager) {
      return res.status(403).json({
        success: false,
        message: "Bạn không có quyền chỉnh sửa phiếu đăng ký này",
      });
    }

    const {
      onBehalfOfUser,
      contactPhone,
      passengersCount,
      passengerNames,
      purpose,
      route,
      departureLocation,
      destination,
      waypoints,
      totalDistanceKm,
      isRoundTrip,
      estimatedDurationMinutes,
      distanceCalculationMethod,
      departureTime,
      departureHour,
      estimatedReturnTime,
      vehicleType,
      requiredSeats,
      notes,
      targetApprover,
    } = req.body;

    let finalRoute = (route || "").trim();
    let finalDepartureLocation = departureLocation ? departureLocation.trim() : "";
    let finalDestination = destination ? destination.trim() : "";

    if (waypoints && Array.isArray(waypoints) && waypoints.length > 0) {
      if (!finalDepartureLocation && waypoints[0]) {
        finalDepartureLocation = waypoints[0].name || waypoints[0].address || "";
      }
      if (!finalDestination && waypoints.length > 1) {
        const lastWp = waypoints[waypoints.length - 1];
        finalDestination = lastWp.name || lastWp.address || "";
      }
      if (!finalRoute) {
        const stopNames = waypoints.map((w) => w.name || w.address);
        finalRoute = stopNames.join(" ➔ ");
        if (totalDistanceKm && Number(totalDistanceKm) > 0) {
          finalRoute += ` (~${totalDistanceKm} km)`;
        }
      }
    }

    if (!purpose || !finalRoute || !departureTime || !estimatedReturnTime || !targetApprover) {
      return res.status(400).json({
        success: false,
        message: "Vui lòng điền đầy đủ các thông tin bắt buộc: Mục đích, Lộ trình, Ngày xuất phát, Ngày về và BGH duyệt",
      });
    }

    const approver = await User.findById(targetApprover);
    if (!approver) {
      return res.status(400).json({ success: false, message: "Người duyệt (BGH) được chọn không tồn tại" });
    }

    // Nếu là Manager/Admin cập nhật lại Cấp trưởng được đăng ký hộ
    if (isAdminOrManager) {
      if (onBehalfOfUser) {
        const targetUser = await User.findById(onBehalfOfUser).populate("department");
        if (targetUser) {
          booking.requester = targetUser._id;
          booking.requesterName = targetUser.name || targetUser.fullName || targetUser.userName || "";
          booking.department = targetUser.department?._id || targetUser.department;
          booking.departmentName = targetUser.department?.departmentName || targetUser.department?.name || "";
          booking.onBehalfOf = true;
        }
      } else if (onBehalfOfUser === "" || onBehalfOfUser === null) {
        // Đổi lại thành tự đăng ký
        const user = await User.findById(userId).populate("department");
        if (user) {
          booking.requester = user._id;
          booking.requesterName = user.name || user.fullName || user.userName || "";
          booking.department = user.department?._id || user.department;
          booking.departmentName = user.department?.departmentName || user.department?.name || "";
          booking.onBehalfOf = false;
        }
      }
    }

    booking.contactPhone = contactPhone || booking.contactPhone;
    booking.passengersCount = Number(passengersCount) || 1;
    booking.passengerNames = passengerNames !== undefined ? passengerNames : booking.passengerNames;
    booking.purpose = purpose.trim();
    booking.route = finalRoute;
    booking.departureLocation = finalDepartureLocation || booking.departureLocation;
    booking.destination = finalDestination !== undefined ? finalDestination : booking.destination;
    if (waypoints !== undefined && Array.isArray(waypoints)) {
      booking.waypoints = waypoints;
    }
    if (totalDistanceKm !== undefined) {
      booking.totalDistanceKm = Number(totalDistanceKm) || 0;
    }
    if (isRoundTrip !== undefined) {
      booking.isRoundTrip = isRoundTrip !== false;
    }
    if (estimatedDurationMinutes !== undefined) {
      booking.estimatedDurationMinutes = Number(estimatedDurationMinutes) || 0;
    }
    if (distanceCalculationMethod !== undefined) {
      booking.distanceCalculationMethod = distanceCalculationMethod;
    }
    booking.departureTime = new Date(departureTime);
    booking.departureHour = departureHour || booking.departureHour;
    booking.estimatedReturnTime = new Date(estimatedReturnTime);
    booking.vehicleType = vehicleType || booking.vehicleType;
    booking.requiredSeats = Number(requiredSeats) || booking.requiredSeats;
    booking.notes = notes !== undefined ? notes : booking.notes;
    booking.targetApprover = targetApprover;

    // Cho phép Admin/Manager điều chỉnh lại tài xế, phương tiện nếu cần thiết
    if (isAdminOrManager) {
      if (req.body.assignedVehicle !== undefined) {
        booking.assignedVehicle = req.body.assignedVehicle || null;
      }
      if (req.body.assignedDriver !== undefined) {
        booking.assignedDriver = req.body.assignedDriver || null;
      }
      if (booking.vehicleType === "SCHOOL_VEHICLE") {
        if (booking.assignedVehicle && booking.assignedDriver && booking.dispatchStatus === "UNASSIGNED") {
          booking.dispatchStatus = "ASSIGNED";
        }
      }
    }

    await booking.save();

    return res.status(200).json({
      success: true,
      message: "Cập nhật phiếu đăng ký xe thành công!",
      data: booking,
    });
  } catch (error) {
    console.error("Lỗi cập nhật phiếu đăng ký xe:", error);
    return res.status(500).json({ success: false, message: error.message || "Lỗi cập nhật phiếu đăng ký xe" });
  }
};

// Lấy danh sách đơn đăng ký xe (phân quyền theo vai trò và bộ lọc thông minh)
const getBookings = async (req, res) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const userRole = (req.user?.role || "").toUpperCase();
    const {
      tab,
      approvalStatus,
      dispatchStatus,
      vehicleType,
      search,
      startDate,
      endDate,
      assignedVehicle,
      assignedDriver,
      department,
      statusGroup,
      page = 1,
      limit = 20,
    } = req.query;

    const isAdminOrManager = userRole === "ADMIN" || userRole === "MANAGER";
    const isBgh = await checkUserIsBgh(userId);

    const query = {};

    // 1. Phân quyền lọc theo tab:
    // Tab "my": Các đơn do chính user tạo hoặc được đăng ký hộ
    if (tab === "my") {
      query.$or = [{ requester: userId }, { createdBy: userId }];
    }
    // Tab "pending_approval": Dành cho BGH duyệt và xem lại các đơn đã duyệt / từ chối
    else if (tab === "pending_approval") {
      if (!isAdminOrManager) {
        query.$or = [
          { targetApprover: userId },
          { approvedBy: userId },
          { targetApprover: null },
        ];
      }
      // Cho phép BGH lọc trạng thái: PENDING (mặc định), hoặc APPROVED (đã duyệt), REJECTED (từ chối), ALL (tất cả)
      if (approvalStatus && approvalStatus !== "ALL") {
        query.approvalStatus = approvalStatus;
      } else if (!approvalStatus) {
        query.approvalStatus = "PENDING";
      }
    }
    // Tab "dispatch": Dành cho người được giao nhiệm vụ phân bổ xe hoặc QTTB/Admin/Manager
    else if (tab === "dispatch") {
      query.approvalStatus = "APPROVED";
      // Đơn xe công nghệ thì không cần phân bổ xe (trừ khi xem ở tab all)
      query.vehicleType = { $ne: "RIDE_HAILING" };
      // Nếu không phải ADMIN hoặc MANAGER, chỉ thấy các đơn được BGH giao cho mình hoặc đơn chưa gán ai
      if (!isAdminOrManager) {
        query.$or = [
          { assignedDispatcher: userId },
          { assignedDispatcher: null },
        ];
      }
    }
    // Tab "assigned_driver": Lịch phân công của riêng tài xế
    else if (tab === "assigned_driver") {
      // Tìm driver liên kết với user này
      const driverRecord = await Driver.findOne({ userAccount: userId, isActive: true });
      if (driverRecord) {
        query.assignedDriver = driverRecord._id;
      } else {
        query.requester = userId; // fallback
      }
    }
    // Tab "all": Cho Admin/Manager hoặc BGH xem tất cả lịch xe của toàn trường
    else {
      // Nếu không phải admin/manager và KHÔNG PHẢI BGH, chỉ xem đơn liên quan đến mình
      if (!isAdminOrManager && !isBgh) {
        // Kiểm tra xem user có phải tài xế không
        const driverRecord = await Driver.findOne({ userAccount: userId, isActive: true });
        query.$or = [
          { requester: userId },
          { createdBy: userId },
          { assignedDispatcher: userId },
          ...(driverRecord ? [{ assignedDriver: driverRecord._id }] : []),
        ];
      }
    }

    // 2. Bộ lọc trạng thái (áp dụng khi không phải pending_approval đã xử lý ở trên)
    if (tab !== "pending_approval" && approvalStatus && approvalStatus !== "ALL") {
      query.approvalStatus = approvalStatus;
    }
    if (dispatchStatus && dispatchStatus !== "ALL") {
      query.dispatchStatus = dispatchStatus;
    }
    if (vehicleType && vehicleType !== "ALL") {
      query.vehicleType = vehicleType;
    }
    if (assignedVehicle && assignedVehicle !== "ALL") {
      query.assignedVehicle = assignedVehicle;
    }
    if (assignedDriver && assignedDriver !== "ALL") {
      query.assignedDriver = assignedDriver;
    }
    if (department && department !== "ALL") {
      query.department = department;
    }

    // 3. Lọc theo khoảng ngày xuất phát
    if (startDate && endDate) {
      query.departureTime = {
        $gte: new Date(startDate),
        $lte: new Date(endDate),
      };
    } else if (startDate) {
      query.departureTime = { $gte: new Date(startDate) };
    } else if (endDate) {
      query.departureTime = { $lte: new Date(endDate) };
    }

    // 4. Tìm kiếm từ khóa thông minh
    if (search && search.trim()) {
      const searchRegex = { $regex: search.trim(), $options: "i" };
      query.$or = [
        { bookingCode: searchRegex },
        { purpose: searchRegex },
        { route: searchRegex },
        { requesterName: searchRegex },
        { destination: searchRegex },
        { departureLocation: searchRegex },
        { passengerNames: searchRegex },
      ];
    }

    // 5. Lọc theo nhóm trạng thái (Chưa chạy / Đã xong) và xác định thứ tự sắp xếp
    let sortCondition = { departureTime: -1 };

    if (statusGroup === "active" || statusGroup === "uncompleted") {
      query.approvalStatus = { $ne: "REJECTED" };
      query.dispatchStatus = { $nin: ["COMPLETED", "CANCELLED"] };
      // Sắp xếp lịch gần nhất nằm lên trên cùng
      sortCondition = { departureTime: 1 };
    } else if (statusGroup === "completed" || statusGroup === "finished") {
      query.$or = [
        { dispatchStatus: { $in: ["COMPLETED", "CANCELLED"] } },
        { approvalStatus: "REJECTED" },
      ];
      // Sắp xếp mới nhất lên đầu
      sortCondition = { departureTime: -1 };
    }

    const skip = (Number(page) - 1) * Number(limit);
    const [bookings, total] = await Promise.all([
      VehicleBooking.find(query)
        .populate({
          path: "requester",
          select: "name fullName userName email mobile phone department position",
          populate: [
            { path: "department", select: "departmentName departmentCode" },
            { path: "position", select: "positionName name abbreviation" },
          ],
        })
        .populate("department", "departmentName departmentCode name")
        .populate({
          path: "targetApprover",
          select: "name fullName userName position department email",
          populate: { path: "position", select: "positionName name abbreviation" },
        })
        .populate({
          path: "approvedBy",
          select: "name fullName userName position department email",
          populate: { path: "position", select: "positionName name abbreviation" },
        })
        .populate({
          path: "assignedDispatcher",
          select: "name fullName userName position department email",
          populate: [
            { path: "position", select: "positionName name abbreviation" },
            { path: "department", select: "departmentName departmentCode" },
          ],
        })
        .populate("assignedVehicle")
        .populate("assignedDriver")
        .populate("departureConfirmedBy", "name fullName userName mobile phone")
        .populate("returnConfirmedBy", "name fullName userName mobile phone")
        .sort(sortCondition)
        .skip(skip)
        .limit(Number(limit)),
      VehicleBooking.countDocuments(query),
    ]);

    return res.status(200).json({
      success: true,
      data: bookings,
      pagination: {
        total,
        page: Number(page),
        limit: Number(limit),
        totalPages: Math.ceil(total / Number(limit)),
      },
    });
  } catch (error) {
    console.error("Lỗi lấy danh sách đơn đăng ký xe:", error);
    return res.status(500).json({ success: false, message: "Lỗi tải danh sách đơn đăng ký xe" });
  }
};

// Thống kê & Phân tích tổng thể dữ liệu điều xe
const getVehicleStats = async (req, res) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const userRole = (req.user?.role || "").toUpperCase();
    const isAdminOrManager = userRole === "ADMIN" || userRole === "MANAGER";
    const isBgh = await checkUserIsBgh(userId);
    const { startDate, endDate, department, vehicleType, assignedVehicle, assignedDriver } = req.query;

    const query = {};
    if (startDate && endDate) {
      query.departureTime = {
        $gte: new Date(startDate),
        $lte: new Date(endDate),
      };
    } else if (startDate) {
      query.departureTime = { $gte: new Date(startDate) };
    } else if (endDate) {
      query.departureTime = { $lte: new Date(endDate) };
    }

    if (department && department !== "ALL") query.department = department;
    if (vehicleType && vehicleType !== "ALL") query.vehicleType = vehicleType;
    if (assignedVehicle && assignedVehicle !== "ALL") query.assignedVehicle = assignedVehicle;
    if (assignedDriver && assignedDriver !== "ALL") query.assignedDriver = assignedDriver;

    // Nếu không phải admin/manager/bgh, chỉ thống kê các đơn liên quan đến user
    if (!isAdminOrManager && !isBgh) {
      const driverRecord = await Driver.findOne({ userAccount: userId, isActive: true });
      query.$or = [
        { requester: userId },
        { createdBy: userId },
        { assignedDispatcher: userId },
        ...(driverRecord ? [{ assignedDriver: driverRecord._id }] : []),
      ];
    }

    const allMatching = await VehicleBooking.find(query)
      .populate("assignedVehicle", "name licensePlate seats")
      .populate("assignedDriver", "fullName phone")
      .populate("department", "departmentName departmentCode")
      .lean();

    const totalBookings = allMatching.length;
    let pendingApproval = 0;
    let approved = 0;
    let rejected = 0;
    let cancelled = 0;

    let unassigned = 0;
    let assigned = 0;
    let inProgress = 0;
    let completed = 0;

    let schoolVehicles = 0;
    let rideHailing = 0;

    let totalPassengers = 0;
    let totalDistanceKm = 0;

    const deptMap = {};
    const vehicleMap = {};
    const driverMap = {};
    const monthlyMap = {};

    for (const b of allMatching) {
      // Approval Status
      if (b.approvalStatus === "PENDING") pendingApproval++;
      else if (b.approvalStatus === "APPROVED") approved++;
      else if (b.approvalStatus === "REJECTED") rejected++;
      else if (b.approvalStatus === "CANCELLED") cancelled++;

      // Dispatch Status
      if (b.dispatchStatus === "UNASSIGNED") unassigned++;
      else if (b.dispatchStatus === "ASSIGNED") assigned++;
      else if (b.dispatchStatus === "IN_PROGRESS") inProgress++;
      else if (b.dispatchStatus === "COMPLETED") completed++;

      // Type
      if (b.vehicleType === "SCHOOL_VEHICLE") schoolVehicles++;
      else if (b.vehicleType === "RIDE_HAILING") rideHailing++;

      // Passengers & distance
      const pax = Number(b.passengersCount) || 1;
      totalPassengers += pax;
      const dist = Number(b.totalDistanceKm) || 0;
      totalDistanceKm += dist;

      // Group by Department
      const deptName = b.departmentName || b.department?.departmentName || "NSG";
      if (!deptMap[deptName]) {
        deptMap[deptName] = { name: deptName, count: 0, distanceKm: 0, passengers: 0 };
      }
      deptMap[deptName].count++;
      deptMap[deptName].distanceKm += dist;
      deptMap[deptName].passengers += pax;

      // Group by Vehicle (nếu có gán xe trường)
      if (b.assignedVehicle) {
        const vKey = `${b.assignedVehicle.name} (${b.assignedVehicle.licensePlate || ""})`;
        if (!vehicleMap[vKey]) {
          vehicleMap[vKey] = { name: vKey, count: 0, distanceKm: 0 };
        }
        vehicleMap[vKey].count++;
        vehicleMap[vKey].distanceKm += dist;
      }

      // Group by Driver
      if (b.assignedDriver) {
        const dName = b.assignedDriver.fullName || "Tài xế";
        if (!driverMap[dName]) {
          driverMap[dName] = { name: dName, count: 0, distanceKm: 0 };
        }
        driverMap[dName].count++;
        driverMap[dName].distanceKm += dist;
      }

      // Monthly distribution
      if (b.departureTime) {
        const d = new Date(b.departureTime);
        const mKey = `Tháng ${d.getMonth() + 1}/${d.getFullYear()}`;
        if (!monthlyMap[mKey]) {
          monthlyMap[mKey] = { month: mKey, count: 0, distanceKm: 0 };
        }
        monthlyMap[mKey].count++;
        monthlyMap[mKey].distanceKm += dist;
      }
    }

    return res.status(200).json({
      success: true,
      data: {
        overview: {
          totalBookings,
          pendingApproval,
          approved,
          rejected,
          cancelled,
          unassigned,
          assigned,
          inProgress,
          completed,
          schoolVehicles,
          rideHailing,
          totalPassengers,
          totalDistanceKm: Math.round(totalDistanceKm * 10) / 10,
        },
        byDepartment: Object.values(deptMap).sort((a, b) => b.count - a.count),
        byVehicle: Object.values(vehicleMap).sort((a, b) => b.count - a.count),
        byDriver: Object.values(driverMap).sort((a, b) => b.count - a.count),
        byMonth: Object.values(monthlyMap),
      },
    });
  } catch (error) {
    console.error("Lỗi lấy thống kê xe:", error);
    return res.status(500).json({ success: false, message: "Lỗi tải thống kê điều xe" });
  }
};

// Chi tiết 1 đơn đăng ký
const getBookingById = async (req, res) => {
  try {
    const { id } = req.params;
    const booking = await VehicleBooking.findById(id)
      .populate({
        path: "requester",
        select: "name fullName userName email mobile phone department position",
        populate: [
          { path: "department", select: "departmentName departmentCode" },
          { path: "position", select: "positionName name abbreviation" },
        ],
      })
      .populate("department", "departmentName departmentCode name")
      .populate({
        path: "targetApprover",
        select: "name fullName userName position department email",
        populate: { path: "position", select: "positionName name abbreviation" },
      })
      .populate({
        path: "approvedBy",
        select: "name fullName userName position department email",
        populate: { path: "position", select: "positionName name abbreviation" },
      })
      .populate({
        path: "assignedDispatcher",
        select: "name fullName userName position department email",
        populate: [
          { path: "position", select: "positionName name abbreviation" },
          { path: "department", select: "departmentName departmentCode" },
        ],
      })
      .populate("assignedVehicle")
      .populate("assignedDriver")
      .populate("departureConfirmedBy", "name fullName userName mobile phone")
      .populate("returnConfirmedBy", "name fullName userName mobile phone");

    if (!booking) {
      return res.status(404).json({ success: false, message: "Không tìm thấy đơn đăng ký xe" });
    }
    return res.status(200).json({ success: true, data: booking });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Lỗi lấy chi tiết đơn đăng ký" });
  }
};

// Phê duyệt / Từ chối đơn đăng ký (Dành cho Ban Giám Hiệu)
const reviewBookingByBGH = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id || req.user?._id;
    const { action, rejectionReason, approvalNotes, assignedDispatcher, vehicleType } = req.body; // action: "APPROVE" hoặc "REJECT"

    const booking = await VehicleBooking.findById(id)
      .populate("requester", "userName fullName email phone")
      .populate("targetApprover", "userName fullName");

    if (!booking) {
      return res.status(404).json({ success: false, message: "Không tìm thấy đơn đăng ký xe" });
    }

    if (booking.approvalStatus !== "PENDING") {
      return res.status(400).json({ success: false, message: "Đơn đăng ký này đã được xử lý trước đó" });
    }

    const approver = await User.findById(userId);

    if (action === "APPROVE") {
      booking.approvalStatus = "APPROVED";
      booking.approvalDate = new Date();
      booking.approvedBy = userId;
      booking.approvalNotes = approvalNotes || "";
      booking.rejectionReason = "";

      // Cho phép BGH thay đổi loại phương tiện: Chuyển sang Xe công nghệ nếu trường không còn xe phù hợp (hoặc ngược lại)
      if (vehicleType && ["SCHOOL_VEHICLE", "RIDE_HAILING"].includes(vehicleType)) {
        booking.vehicleType = vehicleType;
      }

      // Nếu là Xe công nghệ: BGH duyệt là xong, hoàn tất luôn quy trình phân bổ
      if (booking.vehicleType === "RIDE_HAILING") {
        booking.assignedDispatcher = null;
        booking.assignedVehicle = null;
        booking.assignedDriver = null;
        booking.dispatchStatus = "ASSIGNED"; // Đã được duyệt đi xe công nghệ, không cần bước phân bổ xe & tài xế
      } else {
        booking.assignedDispatcher = assignedDispatcher || null; // Lãnh đạo được BGH giao nhiệm vụ phân bổ xe trường
        booking.dispatchStatus = "UNASSIGNED"; // Đưa vào hàng đợi phân bổ xe
      }
    } else if (action === "REJECT") {
      booking.approvalStatus = "REJECTED";
      booking.approvalDate = new Date();
      booking.approvedBy = userId;
      booking.rejectionReason = rejectionReason || "BGH không phê duyệt đơn này.";
      booking.dispatchStatus = "CANCELLED";
    } else {
      return res.status(400).json({ success: false, message: "Hành động phê duyệt không hợp lệ" });
    }

    await booking.save();

    // Lấy thông tin đầy đủ gồm người đăng ký, BGH và lãnh đạo phân bổ để gửi email
    const populatedForEmail = await VehicleBooking.findById(booking._id)
      .populate("requester", "name fullName userName email phone")
      .populate("assignedDispatcher", "name fullName userName email phone position");

    // Gửi email kết quả phê duyệt cho người đăng ký và lãnh đạo được giao xếp xe
    try {
      if (typeof emailService.sendVehicleBookingStatusEmail === "function") {
        emailService.sendVehicleBookingStatusEmail(
          populatedForEmail,
          populatedForEmail.requester,
          approver,
          booking.approvalStatus,
          booking.rejectionReason,
          populatedForEmail.assignedDispatcher
        );
      }
    } catch (e) {
      console.warn("Lỗi gửi mail thông báo kết quả phê duyệt:", e);
    }

    // Gửi thông báo Bot Zalo kết quả phê duyệt cho Người đăng ký và Người được giao xếp xe
    try {
      if (typeof zaloOAService.notifyVehicleBookingStatus === "function") {
        zaloOAService.notifyVehicleBookingStatus(
          populatedForEmail,
          populatedForEmail.requester,
          approver,
          booking.approvalStatus === "APPROVED",
          booking.rejectionReason,
          populatedForEmail.assignedDispatcher
        ).catch((err) => {
          console.warn("Lỗi gửi Zalo trạng thái duyệt xe:", err?.message);
        });
      }
    } catch (e) {
      console.warn("Lỗi gọi Zalo thông báo trạng thái xe:", e);
    }

    return res.status(200).json({
      success: true,
      message: action === "APPROVE" ? "Đã phê duyệt đơn đăng ký xe thành công!" : "Đã từ chối đơn đăng ký xe.",
      data: booking,
    });
  } catch (error) {
    console.error("Lỗi duyệt đơn xe:", error);
    return res.status(500).json({ success: false, message: error.message || "Lỗi xử lý duyệt đơn xe" });
  }
};

// Kiểm tra xung đột lịch trình phân xe (Trùng lịch tài xế hoặc phương tiện)
const checkDispatchConflicts = async (req, res) => {
  try {
    const { departureTime, estimatedReturnTime, excludeBookingId } = req.query;
    if (!departureTime || !estimatedReturnTime) {
      return res.status(400).json({ success: false, message: "Thiếu thông tin thời gian chuyến đi" });
    }

    const start = new Date(departureTime);
    const end = new Date(estimatedReturnTime);

    // Tìm các đơn xe đã phân công (ASSIGNED) hoặc đang đi (IN_PROGRESS) và đã được duyệt trong khoảng thời gian này
    const overlapQuery = {
      approvalStatus: "APPROVED",
      dispatchStatus: { $in: ["ASSIGNED", "IN_PROGRESS"] },
      departureTime: { $lte: end },
      estimatedReturnTime: { $gte: start },
    };

    if (excludeBookingId) {
      overlapQuery._id = { $ne: excludeBookingId };
    }

    const overlappingBookings = await VehicleBooking.find(overlapQuery)
      .populate("assignedDriver", "fullName phone licenseNumber")
      .populate("assignedVehicle", "name licensePlate seats vehicleType")
      .select("bookingCode purpose route departureTime departureHour estimatedReturnTime assignedDriver assignedVehicle requesterName departmentName");

    const busyDrivers = [];
    const busyVehicles = [];

    for (const b of overlappingBookings) {
      if (b.assignedDriver) {
        busyDrivers.push({
          driverId: b.assignedDriver._id.toString(),
          driverName: b.assignedDriver.fullName,
          driverPhone: b.assignedDriver.phone,
          bookingId: b._id,
          bookingCode: b.bookingCode,
          purpose: b.purpose,
          route: b.route,
          requesterName: b.requesterName,
          departmentName: b.departmentName,
          departureTime: b.departureTime,
          departureHour: b.departureHour,
          estimatedReturnTime: b.estimatedReturnTime,
        });
      }
      if (b.assignedVehicle) {
        busyVehicles.push({
          vehicleId: b.assignedVehicle._id.toString(),
          vehicleName: b.assignedVehicle.name,
          licensePlate: b.assignedVehicle.licensePlate,
          bookingId: b._id,
          bookingCode: b.bookingCode,
          purpose: b.purpose,
          route: b.route,
          requesterName: b.requesterName,
          departmentName: b.departmentName,
          departureTime: b.departureTime,
          departureHour: b.departureHour,
          estimatedReturnTime: b.estimatedReturnTime,
        });
      }
    }

    return res.status(200).json({
      success: true,
      data: {
        busyDrivers,
        busyVehicles,
      },
    });
  } catch (error) {
    console.error("Lỗi kiểm tra xung đột phân xe:", error);
    return res.status(500).json({ success: false, message: "Lỗi kiểm tra trùng lịch" });
  }
};

// Điều phối xe & phân bổ tài xế (Dành cho Đơn vị Quản lý xe / Admin)
const dispatchVehicleAndDriver = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id || req.user?._id;
    const { assignedVehicle, assignedDriver, dispatchNotes, rideHailingDetails, forceDispatch } = req.body;

    const booking = await VehicleBooking.findById(id).populate("requester", "userName fullName email phone");
    if (!booking) {
      return res.status(404).json({ success: false, message: "Không tìm thấy đơn đăng ký xe" });
    }

    if (booking.approvalStatus !== "APPROVED") {
      return res.status(400).json({ success: false, message: "Chỉ có thể điều phối những đơn đã được BGH phê duyệt" });
    }

    // Nếu chọn xe trường: Cần có phương tiện và tài xế
    if (booking.vehicleType === "SCHOOL_VEHICLE") {
      if (!assignedVehicle || !assignedDriver) {
        return res.status(400).json({
          success: false,
          message: "Vui lòng chọn cả Phương tiện của trường và Tài xế phân bổ",
        });
      }

      // 1. Kiểm tra trùng lịch tài xế
      const driverConflict = await VehicleBooking.findOne({
        _id: { $ne: booking._id },
        assignedDriver,
        approvalStatus: "APPROVED",
        dispatchStatus: { $in: ["ASSIGNED", "IN_PROGRESS"] },
        departureTime: { $lte: booking.estimatedReturnTime },
        estimatedReturnTime: { $gte: booking.departureTime },
      }).populate("assignedDriver", "fullName phone");

      if (driverConflict && !forceDispatch) {
        const depStr = new Date(driverConflict.departureTime).toLocaleDateString("vi-VN");
        const depH = driverConflict.departureHour || "";
        const driverName = driverConflict.assignedDriver?.fullName || "Tài xế";
        return res.status(400).json({
          success: false,
          hasConflict: true,
          conflictType: "DRIVER",
          message: `⚠️ Cảnh báo trùng lịch: Tài xế ${driverName} đã được phân công lái xe cho chuyến đi [${driverConflict.bookingCode}] (Lộ trình: ${driverConflict.route}) từ ${depH} ngày ${depStr}! Vui lòng chọn tài xế khác.`,
        });
      }

      // 2. Kiểm tra trùng lịch phương tiện
      const vehicleConflict = await VehicleBooking.findOne({
        _id: { $ne: booking._id },
        assignedVehicle,
        approvalStatus: "APPROVED",
        dispatchStatus: { $in: ["ASSIGNED", "IN_PROGRESS"] },
        departureTime: { $lte: booking.estimatedReturnTime },
        estimatedReturnTime: { $gte: booking.departureTime },
      }).populate("assignedVehicle", "name licensePlate");

      if (vehicleConflict && !forceDispatch) {
        const depStr = new Date(vehicleConflict.departureTime).toLocaleDateString("vi-VN");
        const depH = vehicleConflict.departureHour || "";
        const vehicleInfo = `${vehicleConflict.assignedVehicle?.name || "Xe"} (${vehicleConflict.assignedVehicle?.licensePlate || ""})`;
        return res.status(400).json({
          success: false,
          hasConflict: true,
          conflictType: "VEHICLE",
          message: `⚠️ Cảnh báo trùng lịch: Phương tiện ${vehicleInfo} đã được phân công cho chuyến đi [${vehicleConflict.bookingCode}] (Lộ trình: ${vehicleConflict.route}) từ ${depH} ngày ${depStr}! Vui lòng chọn xe khác.`,
        });
      }

      booking.assignedVehicle = assignedVehicle;
      booking.assignedDriver = assignedDriver;
    } else {
      // Xe công nghệ
      if (rideHailingDetails) {
        booking.rideHailingDetails = {
          ...booking.rideHailingDetails,
          ...rideHailingDetails,
        };
      }
    }

    booking.dispatchNotes = dispatchNotes || "";
    booking.dispatchStatus = "ASSIGNED";
    booking.dispatchedBy = userId;
    booking.dispatchedAt = new Date();

    await booking.save();

    const populated = await VehicleBooking.findById(id)
      .populate("assignedVehicle")
      .populate({
        path: "assignedDriver",
        populate: { path: "userAccount", select: "name fullName userName email" },
      })
      .populate("requester", "userName fullName name email phone");

    // Gửi email thông báo điều phối xe thành công cho người đăng ký và tài xế
    try {
      if (typeof emailService.sendVehicleDispatchedEmail === "function") {
        emailService.sendVehicleDispatchedEmail(populated);
      }
    } catch (e) {
      console.warn("Lỗi gửi mail điều xe:", e);
    }

    // Gửi thông báo Bot Zalo phân bổ xe cho Người đăng ký và Tài xế
    try {
      if (typeof zaloOAService.notifyVehicleDispatched === "function") {
        zaloOAService.notifyVehicleDispatched(populated).catch((err) => {
          console.warn("Lỗi gửi Zalo điều phối xe:", err?.message);
        });
      }
    } catch (e) {
      console.warn("Lỗi gọi Zalo thông báo điều xe:", e);
    }

    return res.status(200).json({
      success: true,
      message: "Phân bổ phương tiện và tài xế thành công!",
      data: populated,
    });
  } catch (error) {
    console.error("Lỗi điều phối xe:", error);
    return res.status(500).json({ success: false, message: error.message || "Lỗi điều phối phương tiện" });
  }
};

// Cập nhật trạng thái chuyến đi (IN_PROGRESS, COMPLETED, CANCELLED)
const updateTripStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, actualDepartureTime, actualReturnTime, actualCost } = req.body;
    const currentUserId = req.user?.id || req.user?._id;

    const booking = await VehicleBooking.findById(id);
    if (!booking) return res.status(404).json({ success: false, message: "Không tìm thấy đơn điều xe" });

    if (status) {
      booking.dispatchStatus = status;

      // Tự động ghi nhận thời gian và người xác nhận khi bắt đầu đi
      if (status === "IN_PROGRESS") {
        booking.actualDepartureTime = actualDepartureTime ? new Date(actualDepartureTime) : new Date();
        if (currentUserId) booking.departureConfirmedBy = currentUserId;

        // Cập nhật trạng thái tài xế và xe sang đang chạy / đang sử dụng
        if (booking.assignedDriver) {
          await Driver.findByIdAndUpdate(booking.assignedDriver, { status: "ON_TRIP" });
        }
        if (booking.assignedVehicle) {
          await Vehicle.findByIdAndUpdate(booking.assignedVehicle, { status: "IN_USE" });
        }
      }

      // Tự động ghi nhận thời gian và người xác nhận khi đã về (kết thúc)
      if (status === "COMPLETED") {
        booking.actualReturnTime = actualReturnTime ? new Date(actualReturnTime) : new Date();
        if (currentUserId) booking.returnConfirmedBy = currentUserId;

        // Giải phóng tài xế và xe nếu không còn chuyến đi nào khác đang chạy
        if (booking.assignedDriver) {
          const otherActive = await VehicleBooking.findOne({
            _id: { $ne: booking._id },
            assignedDriver: booking.assignedDriver,
            dispatchStatus: "IN_PROGRESS",
          });
          if (!otherActive) {
            await Driver.findByIdAndUpdate(booking.assignedDriver, { status: "AVAILABLE" });
          }
        }
        if (booking.assignedVehicle) {
          const otherActive = await VehicleBooking.findOne({
            _id: { $ne: booking._id },
            assignedVehicle: booking.assignedVehicle,
            dispatchStatus: "IN_PROGRESS",
          });
          if (!otherActive) {
            await Vehicle.findByIdAndUpdate(booking.assignedVehicle, { status: "AVAILABLE" });
          }
        }
      }
    } else {
      if (actualDepartureTime) booking.actualDepartureTime = new Date(actualDepartureTime);
      if (actualReturnTime) booking.actualReturnTime = new Date(actualReturnTime);
    }

    if (actualCost !== undefined && booking.rideHailingDetails) {
      booking.rideHailingDetails.actualCost = Number(actualCost);
    }

    await booking.save();

    const populatedBooking = await VehicleBooking.findById(booking._id)
      .populate("assignedVehicle")
      .populate("assignedDriver")
      .populate("departureConfirmedBy", "name fullName userName mobile phone")
      .populate("returnConfirmedBy", "name fullName userName mobile phone");

    return res.status(200).json({
      success: true,
      message: "Cập nhật tiến độ chuyến đi thành công",
      data: populatedBooking,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Lỗi cập nhật tiến độ chuyến đi" });
  }
};

// Hủy đơn đăng ký (Người đăng ký tự hủy khi chưa điều phối xe, hoặc Admin hủy bất kỳ)
const cancelBooking = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id || req.user?._id;
    const userRole = (req.user?.role || "").toUpperCase();
    const isAdmin = userRole === "ADMIN" || userRole === "MANAGER";

    const booking = await VehicleBooking.findById(id);
    if (!booking) return res.status(404).json({ success: false, message: "Không tìm thấy đơn đăng ký" });

    if (!isAdmin && booking.requester.toString() !== userId.toString()) {
      return res.status(403).json({ success: false, message: "Bạn không có quyền hủy đơn đăng ký của người khác" });
    }

    if (!isAdmin && (booking.dispatchStatus === "IN_PROGRESS" || booking.dispatchStatus === "COMPLETED")) {
      return res.status(400).json({ success: false, message: "Chuyến đi đang thực hiện hoặc đã kết thúc, không thể hủy" });
    }

    booking.approvalStatus = "CANCELLED";
    booking.dispatchStatus = "CANCELLED";
    await booking.save();

    return res.status(200).json({ success: true, message: "Đã hủy đơn đăng ký xe thành công" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Lỗi hủy đơn đăng ký" });
  }
};

// Xóa hoàn toàn đơn đăng ký xe (Dành riêng cho Admin / Manager)
const deleteBooking = async (req, res) => {
  try {
    const { id } = req.params;
    const userRole = (req.user?.role || "").toUpperCase();
    const isAdmin = userRole === "ADMIN" || userRole === "MANAGER";

    if (!isAdmin) {
      return res.status(403).json({ success: false, message: "Chỉ tài khoản Admin hoặc Manager mới có quyền xóa đơn đăng ký xe" });
    }

    const booking = await VehicleBooking.findByIdAndDelete(id);
    if (!booking) {
      return res.status(404).json({ success: false, message: "Không tìm thấy đơn đăng ký để xóa" });
    }

    return res.status(200).json({ success: true, message: "Đã xóa hoàn toàn đơn đăng ký xe thành công" });
  } catch (error) {
    console.error("Lỗi xóa đơn đăng ký xe:", error);
    return res.status(500).json({ success: false, message: "Lỗi xóa đơn đăng ký xe" });
  }
};

// Lấy số lượng thông báo / việc cần xử lý về điều xe theo vai trò người dùng
const getVehiclePendingCounts = async (req, res) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const userRole = (req.user?.role || "").toUpperCase();
    const isAdminOrManager = userRole === "ADMIN" || userRole === "MANAGER";

    // 1. Kiểm tra vai trò BGH
    const user = await User.findById(userId).populate("position").populate("department");
    const posCode = (user?.position?.positionCode || user?.position?.abbreviation || "").toUpperCase();
    const deptCode = (user?.department?.departmentCode || "").toUpperCase();
    const deptName = (user?.department?.departmentName || "").toLowerCase();
    const isBgh =
      isAdminOrManager ||
      userRole === "BGH" ||
      deptCode === "BGH" ||
      deptName.includes("giám hiệu") ||
      ["HT", "PHT", "QHT"].includes(posCode) ||
      ["HIỆU TRƯỞNG", "Q.HIỆU TRƯỞNG", "PHÓ HIỆU TRƯỞNG"].some((r) => userRole.includes(r));

    // 2. Số lượng đơn chờ BGH duyệt & đã duyệt
    let bghPendingCount = 0;
    let bghApprovedCount = 0;
    if (isBgh) {
      const bghQuery = { approvalStatus: "PENDING" };
      if (!isAdminOrManager) {
        bghQuery.$or = [{ targetApprover: userId }, { targetApprover: null }];
      }
      bghPendingCount = await VehicleBooking.countDocuments(bghQuery);

      const bghApprovedQuery = { approvalStatus: "APPROVED" };
      if (!isAdminOrManager) {
        bghApprovedQuery.$or = [{ targetApprover: userId }, { approvedBy: userId }];
      }
      bghApprovedCount = await VehicleBooking.countDocuments(bghApprovedQuery);
    }

    // 3. Số lượng đơn chờ Lãnh đạo phân bổ xe (Đơn đã duyệt, là xe trường, chưa xếp xe)
    let dispatchPendingCount = 0;
    const dispatchQuery = {
      approvalStatus: "APPROVED",
      dispatchStatus: "UNASSIGNED",
      vehicleType: { $ne: "RIDE_HAILING" },
    };
    if (!isAdminOrManager) {
      dispatchQuery.$or = [{ assignedDispatcher: userId }, { assignedDispatcher: null }];
    }
    dispatchPendingCount = await VehicleBooking.countDocuments(dispatchQuery);

    // 4. Số lượng chuyến xe của Tài xế (Được gán xe mà chưa chạy hoặc đang đi)
    let driverTripCount = 0;
    const driverRecord = await Driver.findOne({
      $or: [
        { userAccount: userId },
        ...(user?.mobile ? [{ phone: user.mobile }] : []),
        ...(user?.phone ? [{ phone: user.phone }] : []),
      ],
      isActive: true,
    });

    if (driverRecord) {
      driverTripCount = await VehicleBooking.countDocuments({
        assignedDriver: driverRecord._id,
        dispatchStatus: { $in: ["ASSIGNED", "IN_PROGRESS"] },
      });
    }

    // 5. Tổng số sự kiện cần xử lý cho người dùng này:
    let totalPending = 0;
    if (isBgh) totalPending += bghPendingCount;
    // Nếu là người được giao phân bổ hoặc admin/manager
    if (isAdminOrManager || dispatchPendingCount > 0) {
      // Nếu user có nhiệm vụ phân bổ cụ thể
      const myDispatchCount = await VehicleBooking.countDocuments({
        approvalStatus: "APPROVED",
        dispatchStatus: "UNASSIGNED",
        assignedDispatcher: userId,
        vehicleType: { $ne: "RIDE_HAILING" },
      });
      totalPending += isAdminOrManager ? dispatchPendingCount : myDispatchCount;
    }
    if (driverRecord) totalPending += driverTripCount;

    return res.status(200).json({
      success: true,
      data: {
        total: totalPending,
        bghPendingCount,
        bghApprovedCount,
        dispatchPendingCount,
        driverTripCount,
        isBgh,
        isDriver: !!driverRecord,
      },
    });
  } catch (error) {
    console.error("Lỗi lấy vehicle pending counts:", error);
    return res.status(500).json({ success: false, message: "Lỗi tải số thông báo điều xe" });
  }
};

// =============================================================
// V. ĐỊNH VỊ, TÍNH KHOẢNG CÁCH & TỐI ƯU HÓA LỘ TRÌNH (ROUTING)
// =============================================================

// Tính toán khoảng cách & lộ trình (dùng OSRM + Haversine fallback)
const calculateRoute = async (req, res) => {
  try {
    const { waypoints, isRoundTrip } = req.body;
    if (!waypoints || !Array.isArray(waypoints) || waypoints.length < 2) {
      return res.status(400).json({
        success: false,
        message: "Cần ít nhất 2 điểm (Điểm đi và Điểm đến) để tính lộ trình",
      });
    }

    const result = await routingService.calculateRoute(waypoints, isRoundTrip !== false);
    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    console.error("Lỗi tính toán lộ trình:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Lỗi khi tính toán lộ trình",
    });
  }
};

// Tối ưu hóa lộ trình ngắn nhất (TSP)
const optimizeRoute = async (req, res) => {
  try {
    const { waypoints, isRoundTrip } = req.body;
    if (!waypoints || !Array.isArray(waypoints) || waypoints.length < 3) {
      return res.status(400).json({
        success: false,
        message: "Cần ít nhất 3 điểm (1 điểm xuất phát và từ 2 điểm đến trở lên) để tối ưu lộ trình",
      });
    }

    const result = await routingService.optimizeRoute(waypoints, isRoundTrip !== false);
    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    console.error("Lỗi tối ưu hóa lộ trình:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Lỗi khi tối ưu hóa lộ trình",
    });
  }
};

// Tìm kiếm tọa độ / gợi ý địa chỉ (Geocoding)
const geocodeAddress = async (req, res) => {
  try {
    const { q } = req.query;
    if (!q || !q.trim()) {
      return res.status(400).json({
        success: false,
        message: "Vui lòng nhập từ khóa tìm kiếm địa chỉ",
      });
    }

    const results = await routingService.geocodeAddress(q.trim());
    return res.status(200).json({
      success: true,
      data: results,
    });
  } catch (error) {
    console.error("Lỗi tìm kiếm địa chỉ:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Lỗi khi tìm kiếm địa chỉ",
    });
  }
};

module.exports = {
  // Vehicle CRUD
  getAllVehicles,
  createVehicle,
  updateVehicle,
  deleteVehicle,

  // Driver CRUD
  getAllDrivers,
  createDriver,
  updateDriver,
  deleteDriver,

  // Booking & Dispatch
  createBooking,
  updateBooking,
  getBookings,
  getVehicleStats,
  getBookingById,
  reviewBookingByBGH,
  checkDispatchConflicts,
  dispatchVehicleAndDriver,
  updateTripStatus,
  cancelBooking,
  deleteBooking,
  getVehiclePendingCounts,

  // Routing & Optimization
  calculateRoute,
  optimizeRoute,
  geocodeAddress,
};
