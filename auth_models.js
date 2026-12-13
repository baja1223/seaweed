import mongoose from "mongoose";

const UserSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true, trim: true, minlength: 3, maxlength: 32 },
  email:    { type: String, required: true, unique: true, lowercase: true, trim: true },
  passwordHash: { type: String, required: true },
  author:   { type: String, default: "john seaweed" },
  displayName: { type: String, maxlength: 40 },
  bio: { type: String, maxlength: 160 },
  avatarHue: { type: Number },
  bot: { type: Boolean, default: false },
  role: { type: String, enum: ["user", "moderator"], default: "user" },
  suspended: { type: Boolean, default: false },
  suspendedReason: { type: String, maxlength: 200, default: "" }
}, { timestamps: true });

export const User = mongoose.model("User", UserSchema);
