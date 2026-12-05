import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";
import path from "path";

dotenv.config({ path: path.resolve(__dirname, "../.env"), quiet: true });
dotenv.config({ quiet: true });

async function seedSuperAdmin(): Promise<void> {
  const supabaseUrl = (
    process.env.SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    ""
  ).trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_KEY || "").trim();

  if (!supabaseUrl || !serviceKey) {
    console.error(
      "[seed:admin] ERROR: SUPABASE_URL (atau NEXT_PUBLIC_SUPABASE_URL) dan SUPABASE_SERVICE_KEY wajib diatur di file .env backend."
    );
    process.exit(1);
  }

  const email = (process.env.SUPER_ADMIN_EMAIL || "axiovamyid@gmail.com").trim();
  const password = process.env.SUPER_ADMIN_PASSWORD;

  if (!password || !password.trim()) {
    console.error(
      "[seed:admin] ERROR: SUPER_ADMIN_PASSWORD kosong atau belum diatur di file .env backend."
    );
    process.exit(1);
  }

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });

  const normalizedEmail = email.toLowerCase();
  const { data: listData, error: listError } = await supabase.auth.admin.listUsers({
    page: 1,
    perPage: 1000,
  });

  if (listError) {
    console.error("[seed:admin] Gagal memeriksa daftar pengguna Supabase Auth:", listError.message);
    process.exit(1);
  }

  const existingUser = (listData?.users || []).find(
    (u) => typeof u.email === "string" && u.email.trim().toLowerCase() === normalizedEmail
  );

  if (!existingUser) {
    const { data: createdData, error: createError } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      app_metadata: {
        role: "super_admin",
      },
    });

    if (createError || !createdData?.user) {
      console.error(
        "[seed:admin] Gagal membuat akun Super Admin:",
        createError?.message || "Unknown error"
      );
      process.exit(1);
    }

    console.log("[seed:admin] SUKSES — Akun Super Admin baru berhasil dibuat di Supabase Auth:", {
      action: "created",
      id: createdData.user.id,
      email: createdData.user.email,
      emailConfirmed: Boolean(createdData.user.email_confirmed_at),
      appMetadata: createdData.user.app_metadata,
    });
    return;
  }

  const mergedAppMetadata = {
    ...(existingUser.app_metadata || {}),
    role: "super_admin",
  };

  const { data: updatedData, error: updateError } = await supabase.auth.admin.updateUserById(
    existingUser.id,
    {
      password,
      email_confirm: true,
      app_metadata: mergedAppMetadata,
    }
  );

  if (updateError || !updatedData?.user) {
    console.error(
      "[seed:admin] Gagal memperbarui akun Super Admin:",
      updateError?.message || "Unknown error"
    );
    process.exit(1);
  }

  console.log("[seed:admin] SUKSES — Akun Super Admin berhasil diperbarui di Supabase Auth:", {
    action: "updated",
    id: updatedData.user.id,
    email: updatedData.user.email,
    emailConfirmed: Boolean(updatedData.user.email_confirmed_at),
    appMetadata: updatedData.user.app_metadata,
  });
}

void seedSuperAdmin().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error("[seed:admin] Unhandled error:", message);
  process.exit(1);
});
