import { createClient } from "@supabase/supabase-js";
import { Readable } from "stream";
import logger from "../monitoring/logger";
import { prisma } from "../lib/prisma";
import { SecretsService } from "./secrets-service";
import { mediaUrlForKey, R2Storage } from "./r2Storage";

interface UploadResult {
  url: string;
  publicUrl: string;
  path: string;
}

interface FileMetadata {
  userId: string;
  fileName: string;
  fileType: string;
  fileSize: number;
  projectId?: string;
  createdAt: Date;
}

export class SupabaseStorageService {
  private static supabaseInstance: any = null;

  private static async getSupabaseClient() {
    if (!this.supabaseInstance) {
      const url = await SecretsService.getSupabaseUrl();
      const key = await SecretsService.getSupabaseServiceRoleKey();

      if (!url || !key) {
        throw new Error("Supabase credentials not configured");
      }

      this.supabaseInstance = createClient(url, key);
    }
    return this.supabaseInstance;
  }

  /**
   * Ensure the uploads bucket exists
   */
  private static async ensureBucketExists(): Promise<void> {
    try {
      const client = await this.getSupabaseClient();
      const { data: buckets, error } = await client.storage.listBuckets();

      if (error) {
        logger.error("Error listing buckets", { error });
        return;
      }

      const bucketExists = buckets?.some((b: any) => b.name === "uploads");

      if (!bucketExists) {
        logger.info("Uploads bucket not found, creating it...");
        const client = await this.getSupabaseClient();
        const { error: createError } = await client.storage.createBucket(
          "uploads",
          {
            public: false, // F-30 remediation: private bucket, use signed URLs
            fileSizeLimit: 52428800, // 50MB
          }
        );

        if (createError) {
          logger.error("Error creating uploads bucket", {
            error: createError,
          });
        } else {
          logger.info("Documents bucket created successfully");
        }
      }
    } catch (error) {
      logger.error("Error ensuring bucket exists", { error });
    }
  }

  /**
   * Upload a file to Supabase storage
   */
  static async uploadFile(
    fileBuffer: Buffer,
    fileName: string,
    mimeType: string,
    userId: string,
    metadata?: FileMetadata
  ): Promise<UploadResult> {
    try {
      // Create a unique filename with timestamp and user ID
      const timestamp = Date.now();
      const uniqueFileName = `${userId}/${timestamp}_${fileName}`;

      let publicUrl: string;
      let storedPath = uniqueFileName;
      if (R2Storage.enabled()) {
        await R2Storage.put(uniqueFileName, fileBuffer, mimeType);
        publicUrl = mediaUrlForKey(uniqueFileName);
      } else {
        const client = await this.getSupabaseClient();
        let { data, error } = await client.storage
          .from("uploads")
          .upload(uniqueFileName, fileBuffer, {
            contentType: mimeType,
            upsert: false,
          });

        if (error && error.message.includes("Bucket not found")) {
          await this.ensureBucketExists();
          const retryResult = await client.storage
            .from("uploads")
            .upload(uniqueFileName, fileBuffer, {
              contentType: mimeType,
              upsert: false,
            });
          data = retryResult.data;
          error = retryResult.error;
        }

        if (error) {
          logger.error("Supabase upload error", {
            error: error.message,
            fileName,
            userId,
          });
          throw new Error(`Upload failed: ${error.message}`);
        }
        storedPath = data!.path;
        publicUrl = client.storage.from("uploads").getPublicUrl(uniqueFileName)
          .data.publicUrl;
      }

      // Store file metadata in the database if provided
      // F-26: Validate projectId ownership before storing file metadata
      if (metadata?.projectId) {
        // Verify the user owns the project before linking the file to it
        const project = await prisma.project.findFirst({
          where: { id: metadata.projectId, user_id: userId },
          select: { id: true },
        });

        if (!project) {
          logger.warn("Project ownership validation failed", {
            userId,
            projectId: metadata.projectId,
            fileName,
          });
          // If projectId validation fails, we still upload the file but
          // we don't link it to any project (stores as personal upload)
          await prisma.file.create({
            data: {
              user_id: userId,
              project_id: null, // No project linkage on validation failure
              file_name: fileName,
              file_path: uniqueFileName,
              file_type: metadata.fileType,
              file_size: metadata.fileSize,
              uploaded_at: metadata.createdAt,
              metadata: {
                ...metadata,
                validationNote: "projectId ownership validation failed",
              },
            },
          });
        } else {
          // Valid project ownership - proceed with normal file record
          await prisma.file.create({
            data: {
              user_id: userId,
              project_id: metadata.projectId,
              file_name: fileName,
              file_path: uniqueFileName,
              file_type: metadata.fileType,
              file_size: metadata.fileSize,
              uploaded_at: metadata.createdAt,
              metadata: metadata,
            },
          });
        }
      } else if (metadata) {
        // Metadata provided but no projectId - store as personal upload
        await prisma.file.create({
          data: {
            user_id: userId,
            project_id: null,
            file_name: fileName,
            file_path: uniqueFileName,
            file_type: metadata.fileType,
            file_size: metadata.fileSize,
            uploaded_at: metadata.createdAt,
            metadata: metadata,
          },
        });
      }

      logger.info("File uploaded successfully", {
        userId,
        fileName,
        fileSize: fileBuffer.length,
        filePath: uniqueFileName,
      });

      return {
        url: storedPath,
        publicUrl,
        path: uniqueFileName,
      };
    } catch (error: any) {
      logger.error("Error uploading file to Supabase", {
        error: error.message,
        fileName,
        userId,
      });
      throw error;
    }
  }

  /**
   * Upload a file to Supabase storage from a Readable stream.
   * Preferred over uploadFile() for large files to avoid buffering in memory.
   */
  static async uploadFileStream(
    stream: Readable,
    fileName: string,
    mimeType: string,
    userId: string,
    metadata?: FileMetadata,
  ): Promise<UploadResult> {
    try {
      const timestamp = Date.now();
      const uniqueFileName = `${userId}/${timestamp}_${fileName}`;

      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        stream.on("data", (chunk: Buffer) => chunks.push(chunk));
        stream.on("error", reject);
        stream.on("end", () => resolve());
      });
      const buffer = Buffer.concat(chunks);

      let publicUrl: string;
      let storedPath = uniqueFileName;
      if (R2Storage.enabled()) {
        await R2Storage.put(uniqueFileName, buffer, mimeType);
        publicUrl = mediaUrlForKey(uniqueFileName);
      } else {
        const client = await this.getSupabaseClient();
        let { data, error } = await client.storage
          .from("uploads")
          .upload(uniqueFileName, buffer, {
            contentType: mimeType,
            upsert: false,
          });

        if (error && error.message.includes("Bucket not found")) {
          await this.ensureBucketExists();
          const retryResult = await client.storage
            .from("uploads")
            .upload(uniqueFileName, buffer, {
              contentType: mimeType,
              upsert: false,
            });
          data = retryResult.data;
          error = retryResult.error;
        }

        if (error) {
          logger.error("Supabase upload stream error", {
            error: error.message,
            fileName,
            userId,
          });
          throw new Error(`Upload failed: ${error.message}`);
        }
        storedPath = data!.path;
        publicUrl = client.storage.from("uploads").getPublicUrl(uniqueFileName)
          .data.publicUrl;
      }

      // F-26: Validate projectId ownership before storing file metadata
      if (metadata?.projectId) {
        const project = await prisma.project.findFirst({
          where: { id: metadata.projectId, user_id: userId },
          select: { id: true },
        });

        if (!project) {
          logger.warn("Project ownership validation failed (stream upload)", {
            userId,
            projectId: metadata.projectId,
            fileName,
          });
          await prisma.file.create({
            data: {
              user_id: userId,
              project_id: null,
              file_name: fileName,
              file_path: uniqueFileName,
              file_type: metadata.fileType,
              file_size: metadata.fileSize,
              uploaded_at: metadata.createdAt,
              metadata: {
                ...metadata,
                validationNote: "projectId ownership validation failed",
              },
            },
          });
        } else {
          await prisma.file.create({
            data: {
              user_id: userId,
              project_id: metadata.projectId,
              file_name: fileName,
              file_path: uniqueFileName,
              file_type: metadata.fileType,
              file_size: metadata.fileSize,
              uploaded_at: metadata.createdAt,
              metadata: metadata,
            },
          });
        }
      } else if (metadata) {
        await prisma.file.create({
          data: {
            user_id: userId,
            project_id: null,
            file_name: fileName,
            file_path: uniqueFileName,
            file_type: metadata.fileType,
            file_size: metadata.fileSize,
            uploaded_at: metadata.createdAt,
            metadata: metadata,
          },
        });
      }

      logger.info("File uploaded via stream successfully", {
        userId,
        fileName,
        fileSize: buffer.length,
        filePath: uniqueFileName,
      });

      return {
        url: storedPath,
        publicUrl,
        path: uniqueFileName,
      };
    } catch (error: any) {
      logger.error("Error uploading file stream to Supabase", {
        error: error.message,
        fileName,
        userId,
      });
      throw error;
    }
  }

  /**
   * Download a file from Supabase storage
   */
  static async downloadFile(filePath: string): Promise<Buffer> {
    try {
      if (R2Storage.enabled()) {
        const fromR2 = await R2Storage.get(filePath);
        if (fromR2) return fromR2;
      }
      const client = await this.getSupabaseClient();
      const { data, error } = await client.storage
        .from("uploads")
        .download(filePath);

      if (error) {
        logger.error("Supabase download error", {
          error: error.message,
          filePath,
        });
        throw new Error(`Download failed: ${error.message}`);
      }

      return Buffer.from(await data.arrayBuffer());
    } catch (error: any) {
      logger.error("Error downloading file from Supabase", {
        error: error.message,
        filePath,
      });
      throw error;
    }
  }

  /**
   * Delete a file from Supabase storage
   */
  static async deleteFile(filePath: string): Promise<boolean> {
    try {
      const removedFromR2 = R2Storage.enabled()
        ? await R2Storage.delete(filePath)
        : false;
      const client = await this.getSupabaseClient();
      const { error } = await client.storage.from("uploads").remove([filePath]);

      if (error && !removedFromR2) {
        logger.error("Supabase delete error", {
          error: error.message,
          filePath,
        });
        throw new Error(`Delete failed: ${error.message}`);
      }

      // Also delete from database
      await prisma.file.deleteMany({
        where: { file_path: filePath },
      });

      logger.info("File deleted successfully", {
        filePath,
      });

      return true;
    } catch (error: any) {
      logger.error("Error deleting file from Supabase", {
        error: error.message,
        filePath,
      });
      return false;
    }
  }

  /**
   * Get file public URL
   */
  static async getFilePublicUrl(filePath: string): Promise<string> {
    if (R2Storage.enabled() && (await R2Storage.exists(filePath))) {
      return mediaUrlForKey(filePath);
    }
    const client = await this.getSupabaseClient();
    const {
      data: { publicUrl },
    } = client.storage.from("uploads").getPublicUrl(filePath);

    return publicUrl;
  }

  /**
   * Create a signed URL for a file
   */
  static async createSignedUrl(
    filePath: string,
    expiresIn: number = 60,
    options?: { download?: string | boolean } // Add options parameter
  ): Promise<string> {
    if (R2Storage.enabled() && (await R2Storage.exists(filePath))) {
      const downloadName =
        typeof options?.download === "string" ? options.download : undefined;
      return R2Storage.presignGet(filePath, expiresIn, downloadName);
    }

    const client = await this.getSupabaseClient();

    const signedUrlOptions: any = {};
    if (options?.download) {
      signedUrlOptions.download = options.download;
    }

    const { data, error } = await client.storage
      .from("uploads")
      .createSignedUrl(filePath, expiresIn, signedUrlOptions);

    if (error) {
      logger.error("Error creating signed URL", { error, filePath });
      throw new Error("Failed to create signed URL");
    }

    return data.signedUrl;
  }
}
