const mongoose = require("mongoose");

const changeItemSchema = new mongoose.Schema(
  {
    field: { type: String, required: true },
    label: { type: String, required: true },
    oldValue: { type: String, default: "" },
    newValue: { type: String, default: "" },
  },
  { _id: false }
);

const historyItemSchema = new mongoose.Schema(
  {
    action: {
      type: String,
      enum: ["SAVE_DRAFT", "SUBMIT", "UPDATE_AND_APPROVE", "UNDO_APPROVE"],
      required: true,
    },
    actor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    actorName: { type: String, default: "" },
    actorRole: { type: String, default: "" },
    summary: { type: String, default: "" },
    changes: { type: [changeItemSchema], default: [] },
    snapshot: { type: mongoose.Schema.Types.Mixed, default: {} },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const phuLuc1BSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    periodType: {
      type: String,
      enum: ["QUARTER", "MONTH", "YEAR"],
      default: "QUARTER",
      required: true,
    },
    year: {
      type: Number,
      required: true,
    },
    quarter: {
      type: Number,
      default: null,
    },
    month: {
      type: Number,
      default: null,
    },
    scores: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    notes: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    selfRank: {
      type: String,
      enum: ["XS", "T", "HTNV", "KHT"],
      default: "XS",
    },
    approvedRank: {
      type: String,
      enum: ["", "XS", "T", "HTNV", "KHT"],
      default: "",
    },
    dob: {
      type: String,
      default: "",
      trim: true,
    },
    partyRole: {
      type: String,
      default: "",
      trim: true,
    },
    unionRole: {
      type: String,
      default: "",
      trim: true,
    },
    totalScoreA: {
      type: Number,
      default: 0,
    },
    kpiScore70: {
      type: Number,
      default: 0,
    },
    bonusScore: {
      type: Number,
      default: 0,
    },
    finalTotalScore: {
      type: Number,
      default: 0,
    },
    approvedScore: {
      type: Number,
      default: null,
    },
    authorityComment: {
      type: String,
      default: "",
      trim: true,
    },
    status: {
      type: String,
      enum: ["DRAFT", "SUBMITTED", "APPROVED"],
      default: "DRAFT",
    },
    submittedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    submittedAt: {
      type: Date,
      default: null,
    },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    approvedAt: {
      type: Date,
      default: null,
    },
    reviewer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    history: {
      type: [historyItemSchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

phuLuc1BSchema.index(
  { user: 1, periodType: 1, year: 1, quarter: 1, month: 1 },
  { unique: true }
);

const PhuLuc1B = mongoose.model("PhuLuc1B", phuLuc1BSchema);

module.exports = PhuLuc1B;
