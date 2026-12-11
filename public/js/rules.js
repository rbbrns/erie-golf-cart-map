/**
 * Town of Erie, Colorado Golf Car Regulations Reference
 * Source: Town of Erie Municipal Code § 6-11-14 (Operation of Golf Cars),
 * erieco.gov/2009/Other-Vehicles, and C.R.S. § 42-1-102 / § 42-4-111.
 */

export const ERIE_GOLF_CART_RULES = {
  codeSection: 'Town of Erie Municipal Code § 6-11-14',
  officialUrl: 'https://www.erieco.gov/2009/Other-Vehicles',
  municodeUrl:
    'https://library.municode.com/co/erie/codes/code_of_ordinances?nodeId=TIT6POTRRE_CH11MOVETR_6-11-14OPGOCA',
  nonEmergencyPhone: '303-441-4444',
  roadRules: [
    {
      title: '25 MPH or Less Town Streets',
      status: 'allowed',
      detail: 'Golf cars may be operated on Town of Erie public streets with a posted speed limit of 25 mph or less.',
    },
    {
      title: 'Mountain View Boulevard Exception',
      status: 'exempt',
      detail: 'Explicitly permitted under Erie § 6-11-14 even where posted at 30 mph (connects Vista Ridge / Colorado National Golf Club).',
    },
    {
      title: 'Shortest Route From Residence',
      status: 'warn',
      detail: 'If you live on a street where golf cars are not allowed, you may drive the shortest route to and from your residence to the nearest permitted street.',
    },
    {
      title: 'Intersections & Crossing Higher-Speed Roads',
      status: 'warn',
      detail: 'Must obey all traffic laws, signals, and stop signs. Direct at-grade (perpendicular) intersection crossings of faster roadways/state highways are permitted to continue onto an allowed street—never drive along >25 mph roads or state highways.',
    },
    {
      title: 'No Sidewalks, Paths, or Trails',
      status: 'prohibited',
      detail: 'Golf cars are strictly prohibited on Town of Erie sidewalks, greenway paths, and multi-use trails (such as Coal Creek Trail).',
    },
  ],
  driverRequirements: [
    'Must be at least 21 years old with a valid driver’s license',
    'Must carry active liability insurance for the golf car',
    'Must follow Colorado child safety restraint laws for young passengers',
    'Must obey all standard motor vehicle traffic laws and posted signs',
    'Vehicle must meet C.R.S. § 42-1-102 "Golf Car" definition (≥ 3 wheels, ≤ 1,300 lbs empty weight, ≤ 4 persons)',
  ],
  mandatoryEquipment: [
    'Front headlamps',
    'Front & rear turn signal lamps',
    'Rear tail lamps & brake/stop lamps',
    'Rearview mirror(s)',
    'Functional parking brake',
    'Front windshield',
    'Seat belts for every occupant',
    'Two rear reflectors (integrated or separate)',
    'Slow-Moving Vehicle (SMV) triangle sign on rear',
  ],
};
