import { Router, Request, Response } from "express";
import { ContactService } from "../../services/contactService";
import { prisma } from "../../lib/prisma";

const router = Router();

const TICKET_PATTERN = /^CW-\d{4}-\d{4}$/i;

// GET /api/contact/status?ticketNumber=&email=
router.get("/status", async (req: Request, res: Response) => {
  try {
    const ticketNumber = String(req.query.ticketNumber || "").trim().toUpperCase();
    const email = String(req.query.email || "").trim().toLowerCase();

    if (!TICKET_PATTERN.test(ticketNumber) || !email.includes("@")) {
      res.status(400).json({
        success: false,
        message: "Enter a ticket number such as CW-2026-0001 and the email used on the ticket.",
      });
      return;
    }

    const ticket = await prisma.contactRequest.findFirst({
      where: {
        ticket_number: ticketNumber,
        email: { equals: email, mode: "insensitive" },
      },
      select: {
        ticket_number: true,
        subject: true,
        status: true,
        created_at: true,
        replied_at: true,
        updated_at: true,
      },
    });

    if (!ticket) {
      res.status(404).json({
        success: false,
        message: "No ticket matches that number and email.",
      });
      return;
    }

    res.status(200).json({
      success: true,
      ticket: {
        ticketNumber: ticket.ticket_number,
        subject: ticket.subject,
        status: ticket.status,
        createdAt: ticket.created_at,
        repliedAt: ticket.replied_at,
        updatedAt: ticket.updated_at,
      },
    });
  } catch (error) {
    console.error("Error looking up contact ticket:", error);
    res.status(500).json({
      success: false,
      message: "Could not look up that ticket.",
    });
  }
});

// POST /api/contact - Handle contact form submission
router.post("/", async (req: Request, res: Response) => {
  try {
    const { name, email, subject, message } = req.body;

    // Validate required fields
    if (!name || !email || !subject || !message) {
      res.status(400).json({
        success: false,
        message: "All fields are required: name, email, subject, message",
      });
      return;
    }

    // Get IP address and user agent from request
    const ip_address =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "unknown";

    const user_agent = req.headers["user-agent"] || "unknown";

    // Process the contact form submission
    const result = await ContactService.handleContactSubmission({
      name,
      email,
      subject,
      message,
      ip_address,
      user_agent,
    });

    res.status(200).json(result);
  } catch (error: any) {
    console.error("Error processing contact form:", error);

    res.status(500).json({
      success: false,
      message: "Failed to process contact form submission",
    });
  }
});

export default router;
