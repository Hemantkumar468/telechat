const cron = require('node-cron');
const mongoose = require('mongoose');
const Status = require('../models/Status');
const MediaCleanupJob = require('../models/MediaCleanupJob');
const { isS3Configured, deleteObjectFromS3 } = require('../config/s3');

const DAILY_CLEANUP_CRON = '0 3 * * *'; // Daily at 03:00 UTC
const STARTUP_SWEEP_DELAY_MS = 15 * 1000;
const STATUS_SWEEP_BATCH_SIZE = 200;
const S3_DELETE_BATCH_SIZE = 100;
const MAX_BATCHES_PER_RUN = 50;

let isCleanupRunning = false;
let scheduledTask = null;

/**
 * Deletes expired Status documents (fallback ahead of MongoDB's background TTL pass)
 * and removes orphaned/expired status media objects from S3 without ever logging secrets or content.
 */
const runStatusCleanup = async () => {
  if (isCleanupRunning) {
    return { skipped: true, reason: 'already_running' };
  }
  if (mongoose.connection.readyState !== 1) {
    return { skipped: true, reason: 'db_not_connected' };
  }

  isCleanupRunning = true;
  const now = new Date();
  let expiredStatusesRemoved = 0;
  let s3ObjectsDeleted = 0;
  let s3DeleteFailures = 0;

  try {
    // 1. Capture media keys from any already-expired Status rows before deleting them from MongoDB
    for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch += 1) {
      const expiredDocs = await Status.find({ expiresAt: { $lte: now } })
        .select('_id mediaKey expiresAt')
        .limit(STATUS_SWEEP_BATCH_SIZE)
        .lean();

      if (expiredDocs.length === 0) break;

      const mediaOps = expiredDocs
        .filter((doc) => typeof doc.mediaKey === 'string' && doc.mediaKey.trim())
        .map((doc) => ({
          updateOne: {
            filter: { key: doc.mediaKey.trim() },
            update: {
              $set: {
                status: 'pending_delete',
                expiresAt: doc.expiresAt || now,
                sourceType: 'status',
                sourceId: doc._id,
              },
              $setOnInsert: {
                key: doc.mediaKey.trim(),
                attempts: 0,
                createdAt: now,
              },
            },
            upsert: true,
          },
        }));

      if (mediaOps.length > 0) {
        await MediaCleanupJob.bulkWrite(mediaOps, { ordered: false });
      }

      const idsToDelete = expiredDocs.map((doc) => doc._id);
      const delResult = await Status.deleteMany({ _id: { $in: idsToDelete } });
      expiredStatusesRemoved += delResult.deletedCount || 0;

      if (expiredDocs.length < STATUS_SWEEP_BATCH_SIZE) break;
    }

    // 2. Delete S3 objects for expired statuses or pending failed deletes
    if (isS3Configured()) {
      for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch += 1) {
        const jobs = await MediaCleanupJob.find({
          $or: [
            { status: 'pending_delete' },
            { sourceType: 'status', expiresAt: { $lte: now } },
          ],
        })
          .sort({ expiresAt: 1 })
          .limit(S3_DELETE_BATCH_SIZE)
          .lean();

        if (jobs.length === 0) break;

        // Guard: never delete an S3 key that is still referenced by a non-expired status
        const statusKeys = jobs
          .filter((job) => job.sourceType === 'status' && job.key)
          .map((job) => job.key);
        const activeDocs =
          statusKeys.length > 0
            ? await Status.find({
                mediaKey: { $in: statusKeys },
                expiresAt: { $gt: now },
              })
                .select('mediaKey')
                .lean()
            : [];
        const activeKeySet = new Set(activeDocs.map((d) => d.mediaKey));

        for (const job of jobs) {
          if (!job.key || activeKeySet.has(job.key)) {
            continue;
          }

          try {
            await deleteObjectFromS3(job.key);
            await MediaCleanupJob.deleteOne({ _id: job._id });
            s3ObjectsDeleted += 1;
          } catch (err) {
            s3DeleteFailures += 1;
            await MediaCleanupJob.updateOne(
              { _id: job._id },
              {
                $inc: { attempts: 1 },
                $set: { status: 'pending_delete' },
              }
            ).catch(() => {});
            console.error('Status cleanup S3 delete error:', err?.name || 'Error');
          }
        }

        if (jobs.length < S3_DELETE_BATCH_SIZE) break;
      }
    }

    if (expiredStatusesRemoved > 0 || s3ObjectsDeleted > 0 || s3DeleteFailures > 0) {
      console.log('Status cleanup completed:', {
        expiredStatusesRemoved,
        s3ObjectsDeleted,
        s3DeleteFailures,
      });
    }

    return {
      skipped: false,
      expiredStatusesRemoved,
      s3ObjectsDeleted,
      s3DeleteFailures,
    };
  } catch (error) {
    console.error('Status cleanup job error:', error?.name || 'Error');
    return {
      skipped: false,
      expiredStatusesRemoved,
      s3ObjectsDeleted,
      s3DeleteFailures,
      failed: true,
    };
  } finally {
    isCleanupRunning = false;
  }
};

/**
 * Starts the daily node-cron S3/expired-status cleanup scheduler (idempotent).
 */
const startStatusCleanupJob = () => {
  if (!scheduledTask) {
    scheduledTask = cron.schedule(
      DAILY_CLEANUP_CRON,
      () => {
        runStatusCleanup().catch(() => {});
      },
      {
        timezone: 'UTC',
        noOverlap: true,
        name: 'status-s3-cleanup',
        unref: true,
      }
    );

    // Run one non-blocking catch-up sweep shortly after boot in case the host slept overnight
    const startupTimer = setTimeout(() => {
      runStatusCleanup().catch(() => {});
    }, STARTUP_SWEEP_DELAY_MS);
    if (typeof startupTimer.unref === 'function') {
      startupTimer.unref();
    }

    console.log('Daily status cleanup job scheduled (03:00 UTC)');
  }

  return scheduledTask;
};

const stopStatusCleanupJob = async () => {
  if (scheduledTask) {
    await scheduledTask.stop();
    scheduledTask = null;
  }
};

module.exports = {
  DAILY_CLEANUP_CRON,
  runStatusCleanup,
  startStatusCleanupJob,
  stopStatusCleanupJob,
};
