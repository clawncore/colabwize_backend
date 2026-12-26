import { prisma } from "../lib/prisma.js";
import logger from "../monitoring/logger";

/**
 * Survey Service for User Onboarding
 * research_areas, has_published, last_published_on, and willing_to_publish are stored on user_surveys.
 */
export class SurveyService {
  /**
   * Submit survey responses
   */
  static async submitSurvey(
    userId: string,
    surveyData: {
      role: string;
      institution?: string;
      fieldOfStudy?: string;
      researchAreas?: string[];
      hasPublished?: boolean;
      lastPublishedOn?: string;
      willingToPublish?: boolean;
      primaryUseCase?: string;
      heardAboutPlatform?: string;
      userGoal?: string;
      mainJob?: string;
    }
  ): Promise<{
    success: boolean;
    message: string;
  }> {
    try {
      // Check if survey already exists
      const existingSurvey = await prisma.userSurvey.findUnique({
        where: { user_id: userId },
      });

      if (existingSurvey) {
        // Keep institution / field fresh for fees & personalization
        await prisma.userSurvey.update({
          where: { user_id: userId },
          data: {
            role: surveyData.role || existingSurvey.role,
            institution:
              surveyData.institution ?? existingSurvey.institution,
            field_of_study:
              surveyData.fieldOfStudy ?? existingSurvey.field_of_study,
            research_areas:
              surveyData.researchAreas ?? existingSurvey.research_areas,
            has_published:
              surveyData.hasPublished ?? existingSurvey.has_published,
            last_published_on:
              surveyData.lastPublishedOn
                ? new Date(surveyData.lastPublishedOn)
                : surveyData.hasPublished === false
                  ? null
                  : existingSurvey.last_published_on,
            willing_to_publish:
              surveyData.willingToPublish ?? existingSurvey.willing_to_publish,
            primary_use_case:
              surveyData.primaryUseCase ?? existingSurvey.primary_use_case,
            heard_about_platform:
              surveyData.heardAboutPlatform ??
              existingSurvey.heard_about_platform,
            user_goal: surveyData.userGoal ?? existingSurvey.user_goal,
            main_job: surveyData.mainJob ?? existingSurvey.main_job,
          },
        });
        return {
          success: true,
          message: "Survey already completed",
        };
      }

      // Create survey
      await prisma.userSurvey.create({
        data: {
          user_id: userId,
          role: surveyData.role,
          institution: surveyData.institution,
          field_of_study: surveyData.fieldOfStudy,
          research_areas: surveyData.researchAreas ?? [],
          has_published: surveyData.hasPublished,
          last_published_on: surveyData.lastPublishedOn
            ? new Date(surveyData.lastPublishedOn)
            : undefined,
          willing_to_publish: surveyData.willingToPublish,
          primary_use_case: surveyData.primaryUseCase,
          heard_about_platform: surveyData.heardAboutPlatform,
          user_goal: surveyData.userGoal,
          main_job: surveyData.mainJob,
        },
      });

      // Mark user survey as completed
      await prisma.user.update({
        where: { id: userId },
        data: { survey_completed: true },
      });

      logger.info("Survey submitted successfully", { userId });

      // Send Discord notification asynchronously (don't block response)
      this.sendDiscordNotification(userId, surveyData).catch((err) =>
        logger.error("Failed to send survey Discord notification", { err })
      );

      return {
        success: true,
        message: "Survey submitted successfully",
      };
    } catch (error) {
      logger.error("Survey submission failed", { error, userId });
      return {
        success: false,
        message: "Failed to submit survey. Please try again.",
      };
    }
  }

  /**
   * Send Discord notification for new survey
   */
  private static async sendDiscordNotification(
    userId: string,
    surveyData: any
  ): Promise<void> {
    const { SecretsService } = await import("./secrets-service.js");
    const webhookUrl = await SecretsService.getSignupSurveyWebhookUrl();

    if (!webhookUrl) return;

    // Get user details for context
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { email: true },
    });

    const embed = {
      title: "New User Survey Submission",
      color: 0x00ff00, // Green
      fields: [
        { name: "User ID", value: userId, inline: true },
        { name: "Email", value: user?.email || "Unknown", inline: true },
        { name: "Plan", value: user?.plan || "Free", inline: true },
        { name: "Role", value: surveyData.role || "N/A", inline: true },
        {
          name: "Research areas",
          value: surveyData.researchAreas?.join(", ") || "N/A",
          inline: false,
        },
        {
          name: "Published a paper",
          value:
            surveyData.hasPublished === true
              ? "Yes"
              : surveyData.hasPublished === false
                ? "No"
                : "N/A",
          inline: true,
        },
        {
          name: "Last published",
          value: surveyData.lastPublishedOn || "N/A",
          inline: true,
        },
        {
          name: "Willing to publish",
          value:
            surveyData.willingToPublish === true
              ? "Yes"
              : surveyData.willingToPublish === false
                ? "No"
                : "N/A",
          inline: true,
        },
        {
          name: "Heard About",
          value: surveyData.heardAboutPlatform || "N/A",
          inline: true,
        },
        { name: "Goal", value: surveyData.userGoal || "N/A", inline: false },
        { name: "Main Job", value: surveyData.mainJob || "N/A", inline: false },
      ],
      timestamp: new Date().toISOString(),
    };

    await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ embeds: [embed] }),
    });
  }

  /**
   * Silent preference upsert — institution / field for pricing & feel later.
   * Does not flip survey_completed by itself.
   */
  static async upsertPreferences(
    userId: string,
    prefs: {
      institution?: string;
      fieldOfStudy?: string;
      role?: string;
    },
  ): Promise<{ success: boolean; message: string }> {
    try {
      const existing = await prisma.userSurvey.findUnique({
        where: { user_id: userId },
      });

      if (existing) {
        await prisma.userSurvey.update({
          where: { user_id: userId },
          data: {
            institution: prefs.institution ?? existing.institution,
            field_of_study: prefs.fieldOfStudy ?? existing.field_of_study,
            role: prefs.role ?? existing.role,
          },
        });
      } else if (prefs.role) {
        await prisma.userSurvey.create({
          data: {
            user_id: userId,
            role: prefs.role,
            institution: prefs.institution,
            field_of_study: prefs.fieldOfStudy,
          },
        });
      } else {
        return { success: false, message: "Role required for first save" };
      }

      return { success: true, message: "Preferences saved" };
    } catch (error) {
      logger.error("Preference upsert failed", { error, userId });
      return { success: false, message: "Failed to save preferences" };
    }
  }

  /**
   * Get survey status
   */
  static async getSurveyStatus(userId: string): Promise<{
    completed: boolean;
    survey?: any;
  }> {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        include: {
          survey: true,
        },
      });

      if (!user) {
        return { completed: false };
      }

      return {
        completed: user.survey_completed,
        survey: user.survey || undefined,
      };
    } catch (error) {
      logger.error("Failed to get survey status", { error, userId });
      return { completed: false };
    }
  }
}
