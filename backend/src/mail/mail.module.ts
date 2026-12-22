import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MailService } from './mail.service';
import { ReliableEmailNotificationService } from './reliable-email-notification.service';

@Module({
  imports: [ConfigModule],
  providers: [MailService, ReliableEmailNotificationService],
  exports: [MailService, ReliableEmailNotificationService],
})
export class MailModule {}
