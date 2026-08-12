import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  And,
  LessThan,
  LessThanOrEqual,
  MoreThanOrEqual,
  In,
  Repository,
} from 'typeorm';
import { Reservation, ReservationStatus } from './reservation.entity';
import { REDIS_CLIENT } from '@/redis/redis.provider';
import Redis from 'ioredis';
import { randomInt } from 'node:crypto';
import { UpdateReservationDto } from './dtos/update-reservation.dto';
import { ReservationGateway } from './reservation.gateway';
import { CreateReservationDto } from './dtos/create-reservation.dto';
import { CategoryService } from '@/category/category.service';
import { NotificationService } from '@/notification/notification.service';
import {
  addMinutes,
  differenceInMinutes,
  format,
  parse,
  startOfDay,
  subMinutes,
} from 'date-fns';
import { SettingService } from '@/setting/setting.service';
import { Category } from '@/category/category.entity';
import { APIFeatures } from '@/common/utils/api-features';
import { ConfirmReservationDto } from './dtos/confirm-reservation.dto';

@Injectable()
export class ReservationService {
  constructor(
    @InjectRepository(Reservation)
    private readonly reservationRepository: Repository<Reservation>,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly reservationGateway: ReservationGateway,
    private readonly categoryService: CategoryService,
    private readonly settingService: SettingService,
    private readonly notificationService: NotificationService,
  ) {}

  async getReservations(query: Record<string, any>): Promise<Reservation[]> {
    const options = new APIFeatures(query)
      .filter()
      .sort()
      .paginate()
      .limitFields()
      .getOptions();

    return await this.reservationRepository.find(options);
  }

  private async validateReservationDateAndTime(
    dto: CreateReservationDto,
    category: Category,
  ): Promise<void> {
    const setting = await this.settingService.getSettings();

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const selectedDate = new Date(dto.date);

    const maxDate = new Date(today);
    maxDate.setDate(today.getDate() + setting.booking_window_days);

    if (
      selectedDate.getTime() < today.getTime() ||
      selectedDate.getTime() > maxDate.getTime()
    ) {
      throw new BadRequestException('Your selected date was expired !');
    }

    const baseTime = parse(dto.seating_time, 'HH:mm', new Date());

    const minTimeDate = subMinutes(baseTime, setting.max_stay_duration);
    const minSeatingTime = format(minTimeDate, 'HH:mm:ss');

    const maxTimeDate = addMinutes(baseTime, category.stay_duration);
    const maxSeatingTime = format(maxTimeDate, 'HH:mm:ss');

    const reservationByDate = await this.reservationRepository.find({
      where: {
        date: dto.date,
        seating_time: And(
          MoreThanOrEqual(minSeatingTime),
          LessThan(maxSeatingTime),
        ),
        status: In([ReservationStatus.RESERVED, ReservationStatus.WAITING]),
      },
    });

    const getMinutes = (timeStr: string): number => {
      const formattedTime = timeStr.slice(0, 5);
      const date = parse(formattedTime, 'HH:mm', new Date());

      return differenceInMinutes(date, startOfDay(date));
    };

    const newStartMinutes = getMinutes(dto.seating_time);

    const usedCapacity = reservationByDate.reduce((acc, cur) => {
      const curStartMinutes = getMinutes(cur.seating_time);
      const curEndMinutes = curStartMinutes + cur.category.stay_duration;

      if (curEndMinutes > newStartMinutes) {
        return acc + cur.guest_count;
      }
      return acc;
    }, 0);

    if (usedCapacity + dto.guest_count > setting.max_capacity) {
      throw new BadRequestException('Your selected time is unavailable');
    }
  }

  async createReservation(dto: CreateReservationDto) {
    const category = await this.categoryService.findOne(dto.category_id);

    // Check Client Selected Category
    if (!category) {
      throw new NotFoundException('There is no category with that id !');
    }

    const settings = await this.settingService.getSettings();
    
    if (dto.guest_count > settings.max_guest_count) {
      throw new BadRequestException(`Max guest count is: ${settings.max_guest_count}`);
    }

    await this.validateReservationDateAndTime(dto, category);

    const otp = randomInt(100000, 1000000).toString(); //Create OTP Code

    await this.redis.set(`otp-${dto.phone_number}`, otp, 'EX', 300); // Save OTP Into Redis

    // Send OTP Code via <SMS || Whatsapp> Service
    // await this.notificationService.sendSMSNotification(`+2${dto.phone_number}`, `Your OTP code is : ${otp}`);
    await this.notificationService.sendWhatsappNotification(
      `+2${dto.phone_number}`,
      `Your OTP code is : ${otp}`,
    );

    const { category_id, ...reservationData } = dto;

    const reservation = this.reservationRepository.create({
      ...reservationData,
      category: {
        id: category.id,
        name: category.name,
        stay_duration: category.stay_duration,
      },
    });

    await this.reservationRepository.save(reservation);

    // Call WebSocket Gateway here to notify gateway
    this.reservationGateway.notifyReservationChange();

    return reservation;
  }

  async confirmReservation(id: string, dto: ConfirmReservationDto) {
    const reservation = await this.reservationRepository.findOneBy({ id });

    if (!reservation) {
      throw new NotFoundException('There is no reservation with that Id!');
    }

    if (reservation.status === ReservationStatus.RESERVED) {
      throw new BadRequestException('Reservation is already confirmed!');
    }

    const savedOTP = await this.redis.get(`otp-${reservation.phone_number}`); // Get OTP Code From Redis

    if (!savedOTP || savedOTP !== dto.otp) {
      throw new UnauthorizedException('OTP code is incorrect or has expired!');
    }

    await this.redis.del(`otp-${reservation.phone_number}`); //Remove OTP Code From Redis After Validation Check

    reservation.status = ReservationStatus.RESERVED;

    await this.reservationRepository.save(reservation);

    const { phone_number, status, created_at, updated_at, ...restData } =
      reservation;

    // Send Reservation Confirmation Via Whatsapp
    await this.notificationService.sendReservationConfirmation(
      `+2${phone_number}`,
      {
        ...restData,
        cancel_url: '',
      },
    );

    // Call WebSocket Gateway here to notify gateway
    this.reservationGateway.notifyReservationChange();

    return reservation;
  }

  async updateReservation(id: string, updateDto: UpdateReservationDto) {
    const reservation = await this.reservationRepository.findOneBy({ id });

    if (!reservation) {
      throw new NotFoundException('Reservation not found');
    }

    if (updateDto.category_id) {
      const category = await this.categoryService.findOne(
        updateDto.category_id,
      );

      // Check Client Selected Category
      if (!category) {
        throw new NotFoundException('There is no category with that id !');
      }
      const { category_id, ...restUpdate } = updateDto;
      Object.assign(reservation, {
        ...restUpdate,
        category: {
          id: category.id,
          name: category.name,
          stay_duration: category.stay_duration,
        },
      });
    } else {
      Object.assign(reservation, updateDto);
    }

    await this.reservationRepository.save(reservation);

    // Call WebSocket Gateway here to notify gateway
    this.reservationGateway.notifyReservationChange();

    return reservation;
  }

  async updateReservationStatus(id: string, status: ReservationStatus) {
    const reservation = await this.reservationRepository.findOneBy({ id });

    if (!reservation) {
      throw new NotFoundException('Reservation not found');
    }

    reservation.status = status;

    await this.reservationRepository.save(reservation);

    // Call WebSocket Gateway here to notify gateway
    this.reservationGateway.notifyReservationChange();

    if (reservation.status === ReservationStatus.RESERVED) {
      // Here Will Send Whatsapp notification about Reservation Confirmation
    }

    return reservation;
  }

  async deleteReservation(id: string) {
    const reservation = await this.reservationRepository.findOneBy({ id });

    if (!reservation) {
      throw new NotFoundException('Reservation not found');
    }

    await this.reservationRepository.remove(reservation);

    // Call WebSocket Gateway here to notify gateway
    this.reservationGateway.notifyReservationChange();

    return { message: 'Reservation deleted successfully' };
  }

  async cancelReservation(id: string) {
    const reservation = await this.reservationRepository.findOneBy({ id });

    if (!reservation) {
      throw new NotFoundException('There is no reservation with that id!');
    }

    reservation.status = ReservationStatus.CANCELED;

    await this.reservationRepository.save(reservation);

    this.reservationGateway.notifyReservationChange();

    return reservation;
  }

  async markOverdueAsWaiting() {
    const today = new Date();
    const currentDateStr = format(today, 'yyyy-MM-dd');
    const currentTimeStr = format(today, 'HH:mm:ss');

    const result = await this.reservationRepository.update(
      {
        date: currentDateStr,
        status: ReservationStatus.RESERVED,
        seating_time: LessThanOrEqual(currentTimeStr),
      },
      {
        status: ReservationStatus.WAITING,
      },
    );

    if (result.affected && result.affected > 0) {
      this.reservationGateway.notifyReservationChange();
    }
  }

  async deleteReservationsOlderThan(cutoffDate: Date) {
    await this.reservationRepository.delete({
      date: LessThan(format(cutoffDate, 'yyyy-MM-dd')),
    });

    this.reservationGateway.notifyReservationChange();
  }
}
